import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { test, type TestContext } from 'node:test';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { ensureDir, resolveCacheRoot } from './core/cache.js';
import { tryExecGitSyncInProcess } from './core/git.js';

function fixture(t: TestContext, parent = tmpdir()) {
  const root = realpathSync(mkdtempSync(join(parent, 'svega-capabilities-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const cache = join(root, 'cache');
  mkdirSync(home);
  const env = {
    PATH: process.env.PATH, HOME: home, USERPROFILE: home, SVEGA_CACHE_DIR: cache,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(home, 'gitconfig'),
  };
  initCommittedGitRepo(repo, {}, 'Initial commit');
  const git = (...args: string[]) => (tryExecGitSyncInProcess(repo, args, env) ?? execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' })).trim();

  async function run(args: readonly string[], code = 0, options: {
    readonly input?: string; readonly env?: NodeJS.ProcessEnv; readonly stderr?: RegExp;
  } = {}) {
    const result = await runCliInProcess(['--cwd', repo, ...args], {
      cwd: root,
      env: { ...env, ...options.env },
      ...(options.input === undefined ? {} : { input: options.input }),
      timeoutMs: 30_000,
    });
    assert.equal(result.code, code, `${args.join(' ')}\n${result.stderr}${result.stdout}`);
    if (options.stderr === undefined) assert.equal(result.stderr, '');
    else assert.match(result.stderr, options.stderr);
    return result.stdout;
  }

  return { root, repo, cache, git, run };
}

test('a custom test mode checks its env file before spawn and supports isolation and scrubbing', async (t) => {
  const { root, repo, cache, git, run } = fixture(t);
  const marker = join(root, 'spawned');
  const probe = join(repo, 'probe.cjs');
  const file = join(repo, 'test file.txt');
  writeFileSync(probe, `
    require('node:fs').writeFileSync(${JSON.stringify(marker)}, '');
    process.stdout.write(JSON.stringify([process.argv[2], process.argv[3], process.env.FIXTURE_TOKEN ?? 'scrubbed']));
  `);
  const command = `"${process.execPath}" "\${packDir}/probe.cjs"`;
  writeFileSync(join(repo, '.svega.json'), JSON.stringify({ tests: { 'migration-check': {
    command: `${command} default`, isolatedCommand: `${command} isolated`,
    scrubEnv: ['FIXTURE_TOKEN'], requireEnvFile: { path: '.env.test', equals: { MODE: 'test' } },
    readOnlyWorktree: true,
  } } }));
  writeFileSync(file, '');
  const envFile = join(repo, '.env.test');
  writeFileSync(envFile, 'MODE=production\n');
  const args = ['test', '--mode', 'migration-check', '--file', file];
  const env = { FIXTURE_TOKEN: 'secret-value' };

  await run(['trust', 'approve']);
  assert.match(await run([...args, '--isolated', '--json'], 1, { env }), /does not match the required value/);
  assert.equal(existsSync(marker), false);
  assert.equal(existsSync(cache), false);

  writeFileSync(envFile, 'MODE=test\n');
  git('add', '.');
  git('commit', '-qm', 'Configure test mode');
  const preview = await run([...args, '--isolated', '--dry-run'], 0, { env });
  assert.ok(preview.includes(`${probe}" isolated '${file}'`));
  assert.match(preview, /Scrub.*FIXTURE_TOKEN/i);
  assert.doesNotMatch(preview, /secret-value/);
  assert.equal(existsSync(marker), false);
  assert.ok((await run(args, 0, { env })).includes(JSON.stringify(['default', file, 'scrubbed'])));
  assert.ok((await run([...args, '--isolated'], 0, { env })).includes(JSON.stringify(['isolated', file, 'scrubbed'])));
  assert.equal(existsSync(marker), true);
  assert.deepEqual(readdirSync(cache), []);
  assert.equal(git('status', '--porcelain', '--ignored'), '');
});

function writePack(root: string, capabilities: object) {
  const pack = join(root, 'pack');
  mkdirSync(pack, { recursive: true });
  writeFileSync(join(pack, 'svega-pack.json'), JSON.stringify({
    version: 1, id: 'fixture-pack', name: 'Fixture policy', scope: 'team', ...capabilities,
  }));
  return pack;
}

test('verify dry-run uses a config bundled with a pack', async (t) => {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const spaced = mkdtempSync(join(cacheRoot, 'capability preview '));
  t.after(() => rmSync(spaced, { recursive: true, force: true }));
  const quoted = (argument: string) => /\s/.test(argument) ? JSON.stringify(argument) : argument;

  for (const parent of [tmpdir(), spaced]) {
    const { root, repo, cache, git, run } = fixture(t, parent);
    const pack = writePack(root, { verify: { config: './browser.config.mjs' } });
    const config = 'throw new Error("dry-run must not load the config");\n';
    writeFileSync(join(pack, 'browser.config.mjs'), config);
    const bundle = join(root, 'pack.tgz');
    await run(['pack', 'bundle', pack, '--out', bundle]);
    await run(['pack', 'add', bundle]);
    const preview = await run(['verify', '--dry-run', '--spec', 'smoke', '--json']);
    assert.match(preview, /"status": "dry-run"/);
    const report: unknown = JSON.parse(preview);
    assert.ok(typeof report === 'object' && report !== null
      && 'command' in report && typeof report.command === 'string'
      && 'configPath' in report && typeof report.configPath === 'string'
      && 'artifactDir' in report && typeof report.artifactDir === 'string', preview);
    assert.equal(basename(report.configPath), 'browser.config.mjs');
    assert.match(relative(join(cache, 'packs'), report.configPath), /^(?!\.\.)/);
    assert.equal(readFileSync(report.configPath, 'utf8'), config);
    assert.equal(report.command, `playwright test --config ${quoted(report.configPath)} --output ${
      quoted(report.artifactDir)} --reporter=json --update-snapshots=none -- smoke`);
    assert.equal(existsSync(join(repo, 'playwright.config.mjs')), false);
    assert.equal(git('status', '--porcelain', '--ignored'), '');
  }
});

test('verify checks the source of an inherited command even when the repo overlay is approved', async (t) => {
  const { root, repo, git, run } = fixture(t);
  const pack = writePack(root, { verify: { command: 'printf "pack verifier ran"' } });
  writeFileSync(join(repo, 'browser.config.mjs'), 'export default {};\n');
  writeFileSync(join(repo, '.svega.json'), JSON.stringify({ verify: { config: './browser.config.mjs' } }));
  git('add', '.');
  git('commit', '-qm', 'Configure verification');
  await run(['pack', 'add', pack]);
  await run(['trust', 'approve']);

  const blocked = await run(['verify', '--json'], 1);
  assert.match(blocked, /trust approval/);
  assert.doesNotMatch(blocked, /"stdout"/);
  await run(['trust', 'add-source', pack]);
  assert.match(await run(['verify', '--json']), /"stdout": "pack verifier ran"/);
  assert.equal(git('status', '--porcelain', '--ignored'), '');
});

test('contract compares requests with a live controller under --api-cwd', async (t) => {
  const { root, repo, run } = fixture(t);
  const api = join(root, 'api');
  mkdirSync(api);
  writeFileSync(join(repo, 'client.js'), 'fetch("/items/123");\n');
  const controller = join(api, 'controller.ts');
  writeFileSync(controller, '@Controller("items")\nclass Items { @Get(":id") show() {} }\n');

  const args = ['contract', '--api-cwd', '../api', '--json'];
  assert.match(await run(args), /"checkedCalls": 1/);
  writeFileSync(controller, '@Controller("items")\nclass Items { @Post(":id") create() {} }\n');
  assert.match(await run(args, 1), /"kind": "method-not-found"/);
});

test('contract uses a trusted pack extractor and its bundled OpenAPI spec', async (t) => {
  const { root, repo, git, run } = fixture(t);
  const pack = writePack(root, { contract: {
    openApiSpec: './api.json', routeExtractor: `"${process.execPath}" "\${packDir}/routes.cjs"`,
  } });
  const marker = join(root, 'extractor-ran');
  const script = join(pack, 'routes.cjs');
  writeFileSync(script, `
    require('node:fs').writeFileSync(${JSON.stringify(marker)}, '');
    process.stdout.write(JSON.stringify([{ method: 'GET', path: '/health' }]));
  `);
  writeFileSync(join(pack, 'api.json'), JSON.stringify({ openapi: '3.0.0', paths: { '/health': { get: {} } } }));
  writeFileSync(join(repo, 'client.js'), 'fetch("/health");\n');
  git('add', '.');
  git('commit', '-qm', 'Add client');
  await run(['pack', 'add', pack]);

  const args = ['contract', '--json'];
  assert.match(await run(args, 1), /trust approval/);
  assert.equal(existsSync(marker), false);
  assert.match(await run([...args, '--route-extractor', `"${process.execPath}" "${script}"`]), /"specDrift": \[\]/);
  rmSync(marker);
  await run(['trust', 'add-source', pack]);
  const report = await run(args);
  assert.match(report, /"checkedCalls": 1/);
  assert.match(report, /"specDrift": \[\]/);
  assert.equal(existsSync(marker), true);
  assert.equal(git('status', '--porcelain', '--ignored'), '');
});

test('formal reads a pack array manifest and fails on drift since the synced commit', async (t) => {
  const { root, repo, cache, git, run } = fixture(t);
  const file = join(repo, 'core.txt');
  writeFileSync(file, 'original\n');
  git('add', '.');
  git('commit', '-qm', 'Add covered file');
  const pack = writePack(root, { formalDir: './formal' });
  const formal = join(pack, 'formal');
  mkdirSync(formal);
  writeFileSync(join(formal, 'model.qnt'), 'module model {}\n');
  writeFileSync(join(formal, 'manifest.json'), JSON.stringify([{
    id: 'core-invariant', file: './model.qnt', invariant: 'safe', coveredFiles: ['core.txt'], syncedCommitSha: git('rev-parse', 'HEAD'),
  }]));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'quint'), '#!/bin/sh\n[ "$1" = verify ] && [ -f "$2" ]\n', { mode: 0o700 });
  const env = { PATH: `${bin}:${process.env.PATH ?? ''}` };
  await run(['pack', 'add', pack]);

  const clean = await run(['formal', '--all', '--json'], 0, { env });
  assert.match(clean, /"status": "pass"/);
  assert.match(clean, /"id": "core-invariant"/);
  writeFileSync(file, 'changed\n');
  git('commit', '-qam', 'Change covered file');
  const drift = await run(['formal', '--all'], 1, { env });
  assert.match(drift, /Quint drift/);
  assert.match(drift, /core-invariant drift/);
  assert.match(drift, /Drifted files core\.txt/);
  assert.equal(readdirSync(cache).some((name) => name.startsWith('quint-')), false);
  assert.equal(git('status', '--porcelain', '--ignored'), '');
});

test('Claude hooks block writes under locked directory patterns despite an approved overlay', async (t) => {
  const { root, repo, git, run } = fixture(t);
  const rules = [
    { id: 'migrations', pattern: 'db/migrations' },
    { id: 'mirror', pattern: '.synced-mirror' },
  ].map((rule) => ({ ...rule, reason: 'Generated files', suggestedCommand: 'generate', enforce: 'locked' }));
  const pack = writePack(root, { scope: 'org', guard: { protectedPaths: rules } });
  writeFileSync(join(repo, '.svega.json'), JSON.stringify({ guard: {
    protectedPaths: rules.map((rule) => ({ ...rule, enforce: 'default', disabled: true })),
  } }));
  git('add', '.');
  git('commit', '-qm', 'Configure repository overlay');
  await run(['pack', 'add', pack]);
  await run(['trust', 'approve']);

  const hook = (path: string, blocked: boolean) => run(['hook', 'claude', '--json'], blocked ? 2 : 0, {
    input: JSON.stringify({ cwd: repo, tool_name: 'Write', tool_input: { file_path: join(repo, path) } }),
    ...(blocked ? { stderr: /Generated files/ } : {}),
  });
  assert.match(await hook('db/migrations/v1/changes.sql', true), /"ruleId": "migrations"/);
  assert.match(await hook('.synced-mirror/nested/asset.txt', true), /"ruleId": "mirror"/);
  assert.doesNotMatch(await hook('db/migrations-notes.txt', false), /"action": "block"/);
  assert.equal(git('status', '--porcelain', '--ignored'), '');
});

test('baseline update scopes structured findings to the check that produced them', async (t) => {
  const { root, git, run } = fixture(t);
  const reports = join(root, 'reports');
  mkdirSync(reports);
  const parsers = ['sarif', 'eslint-json', 'vega-json', 'depcruise-json', 'tsc'];
  const pack = writePack(root, { checks: parsers.map((parser) => ({
    id: `report-${parser}`, parser,
    command: `"${process.execPath}" "\${packDir}/report.cjs" "${join(reports, parser)}"`,
  })) });
  writeFileSync(join(pack, 'report.cjs'), `
    process.stdout.write(require('node:fs').readFileSync(process.argv[2], 'utf8'));
    process.exitCode = 1;
  `);
  const ruleId = 'fixture-rule';
  const message = 'Fixture finding';
  const file = 'fixture.txt';
  const finding = { ruleId, file, severity: 'error', line: 1, message };
  const vega = (findings: readonly object[]) => writeFileSync(join(reports, 'vega-json'), JSON.stringify({ findings }));
  vega([finding]);
  writeFileSync(join(reports, 'sarif'), JSON.stringify({ version: '2.1.0', runs: [{ results: [{
    ruleId, level: 'error', message: { text: message },
    locations: [{ physicalLocation: { artifactLocation: { uri: file } } }],
  }] }] }));
  writeFileSync(join(reports, 'eslint-json'), JSON.stringify([{
    filePath: file, messages: [{ ruleId, severity: 2, message, line: 1 }],
  }]));
  writeFileSync(join(reports, 'depcruise-json'), JSON.stringify({ summary: { violations: [{
    from: file, to: 'other.txt', rule: { name: ruleId, severity: 'error' },
  }] } }));
  writeFileSync(join(reports, 'tsc'), `${file}(1,1): error TS2322: ${message}\n`);

  await run(['pack', 'add', pack]);
  await run(['trust', 'add-source', pack]);
  const args = ['check', '--json'];
  assert.equal(((await run(args, 1)).match(/"status": "fail"/g) ?? []).length, parsers.length + 1);
  assert.match(await run(['baseline', '--update']), /5 fingerprints/);
  const baselined = await run(args);
  assert.equal((baselined.match(/"suppressedBaselineCount": 1/g) ?? []).length, parsers.length);

  vega([finding, { ...finding, line: 2 }]);
  const rejected = await run(args, 1);
  assert.equal((rejected.match(/"ruleId": "fixture-rule"/g) ?? []).length, 1);
  assert.match(rejected, /"line": 2/);
  assert.equal((rejected.match(/"suppressedBaselineCount": 1/g) ?? []).length, parsers.length);
  assert.equal(git('status', '--porcelain', '--ignored'), '');
});

test('verify checks trust for the pack environment before running an approved command', async (t) => {
  const { root, repo, run } = fixture(t);
  const pack = writePack(root, { verify: { env: { FIXTURE_MARKER: 'pack environment' } } });
  writeFileSync(join(repo, '.svega.json'), JSON.stringify({ verify: { command: 'printf "%s" "$FIXTURE_MARKER"' } }));
  await run(['pack', 'add', pack]);
  await run(['trust', 'approve']);

  assert.match(await run(['verify', '--dry-run', '--json']), /"status": "dry-run"/);
  assert.match(await run(['verify', '--json'], 1), /trust approval/);
  await run(['trust', 'add-source', pack]);
  assert.match(await run(['verify', '--json']), /"stdout": "pack environment"/);
});
