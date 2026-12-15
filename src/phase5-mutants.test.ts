import { missionTestBinary } from './mission-exercise.test.fixture.js';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, sep } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolvePackSource } from './core/pack-sources.js';
import { runStep } from './runners/feature-step.js';
import type { PackScope } from './types.js';

const cli = fileURLToPath(new URL('./cli.js', import.meta.url));
const project = fileURLToPath(new URL('..', import.meta.url));
const skills = ['svega', 'svega-help', 'svega-pack', 'svega-verify', 'svega-autopilot'];

function record(value: unknown) {
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value));
  return Object.fromEntries<unknown>(Object.entries(value));
}

function trackedFiles() {
  return execFileSync('git', ['ls-files', '-z'], { cwd: project, encoding: 'utf8' }).split('\0').filter(Boolean);
}

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'svega-phase5-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const cache = join(root, 'cache');
  await Promise.all([mkdir(repo), mkdir(home)]);
  const env = {
    ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: undefined, XDG_CACHE_HOME: undefined,
    GIT_CONFIG_GLOBAL: join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1',
    CLAUDE_CONFIG_DIR: undefined, CODEX_HOME: undefined, GEMINI_CLI_HOME: undefined,
    NODE_TEST_CONTEXT: undefined, SVEGA_CACHE_DIR: cache, SVEGA_PSTACK: undefined,
  };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
  git('init', '--quiet');
  git('config', 'user.name', 'Vega Fixture');
  git('config', 'user.email', 'fixture@example.test');
  git('commit', '--quiet', '--allow-empty', '-m', 'Initial commit');

  async function run(args: readonly string[], code = 0, overrides: NodeJS.ProcessEnv = {}) {
    return new Promise<string>((resolve, reject) => {
      execFile(process.execPath, [cli, ...args], { cwd: repo, env: { ...env, ...overrides }, timeout: 30_000 },
        (error, stdout, stderr) => {
          const actual = error === null ? 0 : error.code;
          try {
            assert.equal(actual, code, `${args.join(' ')}\n${stderr}\n${stdout}`);
            resolve(stdout);
          } catch (failure) {
            reject(failure);
          }
        });
    });
  }

  async function json(args: readonly string[], code = 0, overrides?: NodeJS.ProcessEnv) {
    const result: unknown = JSON.parse(await run([...args, '--json'], code, overrides));
    return record(result);
  }

  return { root, repo, home, cache, git, run, json };
}

test('Phase 5 trust blocks custom checks and tests until the current config hash is approved', async (t) => {
  const { root, repo, json } = await fixture(t);
  const probe = join(root, 'probe.cjs');
  const spy = join(root, 'observe-shell.cjs');
  const trace = join(root, 'shell.log');
  const check = join(root, 'check.marker');
  const unit = join(root, 'test.marker');
  await writeFile(probe, "require('node:fs').writeFileSync(process.argv[2], 'ran');\n");
  await writeFile(spy, `
const { ChildProcess } = require('node:child_process');
const { appendFileSync } = require('node:fs');
const { basename } = require('node:path');
const spawn = ChildProcess.prototype.spawn;
ChildProcess.prototype.spawn = function (options) {
  const name = basename(options.file).toLowerCase();
  if (['sh', 'bash', 'dash', 'zsh', 'cmd.exe', 'powershell.exe', 'pwsh.exe'].includes(name)) {
    appendFileSync(process.env.SVEGA_FIXTURE_SHELL_TRACE, name + '\\n');
  }
  return spawn.call(this, options);
};
`);
  const command = (marker: string) => [process.execPath, probe, marker].map((arg) => `"${arg}"`).join(' ');
  const overlay = { checks: [{ id: 'fixture-check', command: command(check) }], tests: {
    'fixture-mode': { command: command(unit) },
  } };
  const config = join(repo, '.svega.json');
  await writeFile(config, JSON.stringify(overlay));

  const env = { NODE_OPTIONS: `--require "${spy.replaceAll('\\', '/')}"`, SVEGA_FIXTURE_SHELL_TRACE: trace };
  const checkGate = (code: number) => json(['check'], code, env);
  const testGate = (code: number) => json(['test', '--mode', 'fixture-mode'], code, env);
  async function assertBlocked(status: string) {
    assert.equal((await json(['trust', 'status'])).status, status);
    assert.match(JSON.stringify(await checkGate(1)), /fixture-check requires trust approval/);
    assert.match(JSON.stringify(await testGate(1)), /require approval/);
    for (const marker of [check, unit, trace]) await assert.rejects(realpath(marker), { code: 'ENOENT' });
  }
  await assertBlocked('untrusted');
  assert.equal((await json(['trust', 'approve'])).status, 'trusted');
  assert.equal((await checkGate(0)).status, 'pass');
  assert.equal((await testGate(0)).status, 'pass');
  assert.equal((await readFile(trace, 'utf8')).trim().split('\n').length, 2);
  for (const marker of [check, unit, trace]) await rm(await realpath(marker));
  await writeFile(config, JSON.stringify(overlay, null, 2));
  await assertBlocked('changed');
});

test('Phase 5 onboarding and the four-stage mission keep the source worktree clean', async (t) => {
  for (const stack of ['node-ts', 'generic']) await t.test(stack, async (t) => {
    const { root, repo, home, cache, run, json, git } = await fixture(t);
    const file = stack === 'node-ts' ? 'index.ts' : 'example.txt';
    const contents = stack === 'node-ts' ? 'export const answer: number = 42;\n' : 'The answer is 42.\n';
    await writeFile(join(repo, file), contents.replace('42', '41'));
    if (stack === 'node-ts') {
      await writeFile(join(repo, 'package.json'), JSON.stringify({ name: 'fixture', devDependencies: { typescript: '^5.8.3' } }));
      await writeFile(join(repo, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true }, files: [file] }));
      await writeFile(join(repo, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
      await writeFile(join(repo, 'fixture.test.cjs'), "require('node:test')('fixture unit test', () => {});\n");
    }
    git('add', '.');
    git('commit', '--quiet', '-m', 'Add fixture files');
    const base = git('rev-parse', 'HEAD');
    await mkdir(join(home, '.claude'));
    await mkdir(join(home, '.codex'));
    const ready = await json(['init']);
    assert.equal(ready.dryRun, false);
    const doctor = await json(['doctor']);
    assert.ok(Array.isArray(doctor.checks));
    assert.equal(doctor.checks.map(record).find(({ id }) => id === 'baseline')?.status, 'ok');
    const { repo: context } = await json(['context']);
    assert.equal(record(context).stack, stack);
    if (stack === 'node-ts') assert.equal(record(context).packageManager, 'pnpm');
    const gate = await json(['check', '--full']);
    assert.equal(gate.status, 'pass');
    assert.ok(Array.isArray(gate.checks));
    if (stack === 'node-ts') assert.equal(gate.checks.map(record).find(({ tool }) => tool === 'tsc')?.status, 'pass');

    const pack = await json(['pack', 'init', 'fixture', '--scope', 'team']);
    assert.ok(typeof pack.path === 'string' && pack.path.startsWith(join(home, '.config', 'svega') + sep));
    assert.equal((await json(['pack', 'validate', pack.path])).valid, true);
    assert.equal((await json(['pack', 'test-guard', pack.path, '--write', 'example.txt'])).action, 'allow');

    const mission = await json(['mission', 'prepare', '--prompt', 'Update the fixture answer', '--base', base,
      '--test-mode', 'unit']);
    const { runId, jobs } = mission;
    assert.ok(typeof runId === 'string');
    assert.ok(Array.isArray(jobs));
    assert.equal(jobs.length, 1);
    const { jobId, worktreePath, branchName } = record(jobs[0]);
    assert.ok(typeof jobId === 'string' && typeof branchName === 'string');
    assert.ok(typeof worktreePath === 'string' && worktreePath.startsWith(join(cache, 'worktrees', 'mission') + sep));
    await writeFile(join(worktreePath, file), contents);
    const missionGate = await json(['mission', 'gate', runId, jobId,
      ...(stack === 'generic' ? ['--svega-bin', missionTestBinary(root, file, contents)] : [])]);
    assert.equal(missionGate.status, 'pass');
    assert.ok(Array.isArray(missionGate.checks));
    if (stack === 'node-ts') {
      const unit = missionGate.checks.map(record).find(({ id }) => id === 'test');
      assert.equal(unit?.status, 'pass');
      assert.match(String(unit?.stdout), /ok 1 - fixture unit test/);
      assert.deepEqual(record(unit?.command), { command: process.execPath, args: [cli, 'test', '--mode', 'unit'], cwd: worktreePath });
    }
    const outcome = await json(['mission', 'finalize', runId, jobId, '--verdict', 'approve', '--summary', 'Checked the fixture diff']);
    assert.equal(outcome.verdict, 'approve');
    assert.equal(outcome.commitSha, git('rev-parse', branchName));
    assert.equal(git('show', `${branchName}:${file}`), contents.trim());
    await assert.rejects(realpath(worktreePath), { code: 'ENOENT' });
    await run(['digest']);
    assert.equal(git('rev-parse', 'HEAD'), base);
    assert.equal(git('status', '--porcelain', '--untracked-files=all', '--ignored=matching'), '');
  });
});

test('Phase 5 pack layers preserve locked governance and bundles enforce SHA-256 pins', async (t) => {
  const { root, repo, cache, run, json } = await fixture(t);
  const layers = ['personal', 'org', 'team', 'product', 'project'] satisfies PackScope[];
  const scopes = [...layers, 'repo'];
  const rules = (scope: string, index: number) => [index - 1, index]
    .filter((pair) => pair >= 0 && pair < scopes.length - 1)
    .map((pair) => ({ id: `precedence-${pair}`, pattern: `${scope}/**`, reason: scope, suggestedCommand: 'git status' }));
  const locked = (id: string) => ({ id, pattern: 'protected/**', reason: 'Org governance', suggestedCommand: 'git status', enforce: 'locked' });
  const changed = (id: string) => ({ ...locked(id), pattern: 'weakened/**', enforce: 'default' });

  for (const [index, scope] of [...layers].reverse().entries()) {
    const directory = join(root, scope);
    await mkdir(directory);
    await writeFile(join(directory, 'svega-pack.json'), JSON.stringify({
      id: scope, name: scope, scope, version: 1,
      guard: { protectedPaths: [
        ...rules(scope, layers.length - index - 1),
        ...(scope === 'org' ? [locked('locked-disable'), locked('locked-weaken')]
          : scope === 'personal' ? [{ ...changed('locked-disable'), disabled: true }, changed('locked-weaken')] : []),
      ] },
    }));
    await run(['pack', 'add', directory]);
  }
  await writeFile(join(repo, '.svega.json'), JSON.stringify({ guard: { protectedPaths: [
    ...rules('repo', scopes.length - 1), { ...locked('locked-disable'), disabled: true }, changed('locked-weaken'),
  ] } }));

  const effective = await run(['pack', 'explain']);
  const appliedScopes = effective.split('\n').filter((line) => /^  \w+ \w+ \(/.test(line));
  assert.deepEqual(appliedScopes.map((line) => line.trim().split(' ')[0]), ['core', ...scopes]);
  for (const [index, scope] of scopes.slice(1).entries()) {
    assert.ok(effective.includes(`precedence-${index} ${scope}/** (${scope}/${scope})`), effective);
  }
  for (const id of ['locked-disable', 'locked-weaken']) {
    assert.ok(effective.includes(`${id} protected/** (org/org, locked)`), effective);
  }
  assert.doesNotMatch(effective, /weakened/);

  const artifact = join(root, 'org.tgz');
  const bundle = await json(['pack', 'bundle', join(root, 'org'), '--out', artifact]);
  const sha256 = createHash('sha256').update(await readFile(artifact)).digest('hex');
  assert.equal(bundle.sha256, sha256);
  assert.equal((await readFile(artifact + '.sha256', 'utf8')).trim(), sha256);
  const registration = { id: 'org', source: artifact, sha256, addedAt: '' };
  const options = { cachePacksDir: join(cache, 'packs'), worktreeRoot: repo };
  const resolved = await resolvePackSource(registration, options);
  assert.equal(resolved.sha256, sha256);
  assert.equal(resolved.manifest.id, 'org');
  await appendFile(artifact, 'changed');
  await assert.rejects(resolvePackSource(registration, options), /SHA-256 mismatch/);
});

test('Phase 5 pstack auto-detection honors each opt-out', async (t) => {
  const { home, repo, json } = await fixture(t);
  const skill = join(home, '.agents', 'skills', 'poteto-mode');
  await mkdir(skill, { recursive: true });
  const skillPath = join(skill, 'SKILL.md');
  await writeFile(skillPath, '# Fixture skill\n');

  async function expectPstack(enabled: boolean, source: string, flags: readonly string[] = [], env?: NodeJS.ProcessEnv) {
    const { pstack } = await json(['context', ...flags], 0, env);
    assert.deepEqual(pstack, { detected: true, enabled, skillPath, mode: enabled ? 'auto' : 'off', source });
  }

  await expectPstack(true, 'default');
  await expectPstack(false, 'env', ['--pstack'], { SVEGA_PSTACK: '0' });
  await expectPstack(false, 'cli', ['--no-pstack']);
  await json(['config', 'set', 'pstack', 'off']);
  await expectPstack(false, 'global');
  await json(['config', 'set', 'pstack', 'auto']);
  await expectPstack(true, 'global');
  await writeFile(join(repo, '.svega.json'), JSON.stringify({ pstack: { enabled: false } }));
  await expectPstack(false, 'repo');
});

test('Phase 5 init and install link every skill and install hooks without MCP registrations', async (t) => {
  const { home, root, json, git } = await fixture(t);
  const claude = join(home, '.claude');
  const shared = join(home, '.agents', 'skills');
  await mkdir(claude);

  async function checkSkillLinks(directory: string) {
    for (const skill of skills) {
      const path = join(directory, skill);
      assert.ok((await lstat(path)).isSymbolicLink(), path);
      assert.equal(await realpath(path), await realpath(join(project, 'skills', skill)));
      assert.match(await readFile(join(path, 'SKILL.md'), 'utf8'), new RegExp(`^name: ${skill}$`, 'm'));
    }
  }

  async function checkZeroMcp() {
    for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const path = join(entry.parentPath, entry.name);
      assert.doesNotMatch(await readFile(path, 'utf8'), /\bmcpServers\b/, path);
    }
    assert.equal(git('status', '--porcelain'), '');
  }

  await json(['init']);
  await checkSkillLinks(join(claude, 'skills'));
  await checkSkillLinks(shared);
  const bin = join(project, 'bin', 'svega');
  const word = /^[\w./-]+$/.test(bin) ? bin : `'${bin.replaceAll("'", `'"'"'`)}'`;
  const settings = record(JSON.parse(await readFile(join(claude, 'settings.json'), 'utf8')));
  assert.deepEqual(record(settings.hooks).PreToolUse, [{ matcher: 'Bash|Shell|Edit|Write|MultiEdit|NotebookEdit|apply_patch', hooks: [{ type: 'command', command: `${word} hook claude` }] }]);
  await checkZeroMcp();

  await json(['install', '--harness', 'all']);
  const installed = {
    '.config/opencode': ['plugins/svega-safety.js', /tool\.execute\.before/],
    '.claude': ['settings.json', /PreToolUse/],
    '.codex': ['hooks.json', /PreToolUse/],
    '.cursor': ['hooks.json', /preToolUse/],
    '.grok': ['hooks/svega.json', /PreToolUse/],
    '.gemini': ['settings.json', /BeforeTool/],
    '.codeium/windsurf': ['hooks.json', /pre_run_command[\s\S]*pre_write_code/],
    '.config/devin': ['config.json', /PreToolUse/],
  } satisfies Record<string, readonly [string, RegExp]>;
  for (const [directory, [hook, event]] of Object.entries(installed)) {
    await checkSkillLinks(join(home, directory, 'skills'));
    assert.match(await readFile(join(home, directory, hook), 'utf8'), event);
  }
  await checkSkillLinks(join(home, '.t3', 'skills'));
  await checkSkillLinks(shared);
  await checkZeroMcp();
});

test('Phase 5 tracked files contain no hardcoded personal home paths', async () => {
  const personalPath = /\/Users\/(?!<name>\/)[a-zA-Z0-9._-]+\//;
  const ignored = /^(?:\.git\/|node_modules\/|dist\/|package-lock\.json$)/;
  const leaks: string[] = [];
  for (const file of trackedFiles().filter((file) => !ignored.test(file))) {
    if (personalPath.test(file) || personalPath.test(await readFile(join(project, file), 'utf8'))) leaks.push(file);
  }
  assert.deepEqual(leaks, []);
});

test('Phase 5 npm pack builds and includes the CLI and all six skills from clean sources', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'svega-npm-pack-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'source');
  const outputDirectory = join(root, 'out');
  const home = join(root, 'home');
  const cache = join(root, 'cache');
  const temporary = join(root, 'tmp');
  const extract = join(root, 'extract');
  await Promise.all([mkdir(directory), mkdir(outputDirectory), mkdir(home), mkdir(cache), mkdir(temporary), mkdir(extract)]);
  await Promise.all(trackedFiles().map(async (file) => {
    const destination = join(directory, file);
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(join(project, file), destination);
  }));
  await assert.rejects(lstat(join(directory, 'dist')), { code: 'ENOENT' });
  await symlink(join(project, 'node_modules'), join(directory, 'node_modules'), 'junction');

  const manifest = record(JSON.parse(await readFile(join(directory, 'package.json'), 'utf8')));
  assert.ok(Array.isArray(manifest.files));
  for (const file of ['dist/', 'bin/', 'skills/']) assert.ok(manifest.files.includes(file), file);

  const nodeDirectory = dirname(await realpath(process.execPath));
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: cache,
    npm_config_cache: cache,
    npm_config_offline: 'true',
    npm_config_update_notifier: 'false',
    npm_config_registry: 'http://127.0.0.1:9/',
    npm_config_fetch_retries: '0',
    TMPDIR: temporary,
    TEMP: temporary,
    PATH: [nodeDirectory, process.env.PATH].filter((entry): entry is string => entry !== undefined && entry !== '').join(delimiter),
  };
  assert.equal(env.PATH?.split(delimiter)[0], nodeDirectory);
  const pack = await runStep('npm pack --json --pack-destination ../out > ../out/pack.json', directory, env, 30_000);
  assert.equal(pack.evidence.timedOut, false, pack.tail);
  assert.equal(pack.signal, null, pack.tail);
  assert.equal(pack.evidence.exitCode, 0, pack.tail);
  const packed: unknown = JSON.parse(await readFile(join(outputDirectory, 'pack.json'), 'utf8'));
  assert.ok(Array.isArray(packed) && packed.length === 1);
  const packedRecord = record(packed[0]);
  const { files } = packedRecord;
  assert.ok(Array.isArray(files));
  const paths = new Set(files.map((file: unknown) => record(file).path));
  for (const file of ['dist/cli.js', 'bin/svega', 'LICENSE', 'README.md', 'README.ja.md', 'SECURITY.md', 'CONTRIBUTING.md', 'CHANGELOG.md',
    ...[...skills, 'svega-evolve'].map((skill) => `skills/${skill}/SKILL.md`)]) {
    assert.ok(paths.has(file), file);
  }
  assert.deepEqual([...paths].filter((file) => typeof file === 'string' && /^dist\/(?:\S*\.test\.|\S*\.map$)/.test(file)), []);
  assert.ok([...paths].every((file) => typeof file === 'string'
    && /^(?:bin\/|dist\/|skills\/|LICENSE$|README\.md$|README\.ja\.md$|SECURITY\.md$|CONTRIBUTING\.md$|CHANGELOG\.md$|package\.json$)/.test(file)));
  assert.equal(record(manifest.scripts).prepack, 'npm run build');

  const archives = (await readdir(outputDirectory)).filter((file) => file.endsWith('.tgz'));
  assert.equal(archives.length, 1);
  assert.equal(packedRecord.filename, archives[0]);
  const archive = join(outputDirectory, archives[0] ?? '');
  execFileSync('tar', ['-xzf', archive, '-C', extract], { timeout: 10_000, killSignal: 'SIGKILL' });
  const packageDirectory = join(extract, 'package');
  async function inventory(directory: string, prefix = ''): Promise<string[]> {
    const entries = await readdir(directory, { withFileTypes: true });
    const nested = await Promise.all(entries.map(async (entry) => {
      const relative = join(prefix, entry.name).split(sep).join('/');
      return entry.isDirectory()
        ? inventory(join(directory, entry.name), relative)
        : [relative];
    }));
    return nested.flat().sort();
  }
  const packedPaths = [...paths].map(String).sort();
  assert.deepEqual(await inventory(packageDirectory), packedPaths);
  for (const file of packedPaths) {
    assert.deepEqual(await readFile(join(packageDirectory, file)), await readFile(join(directory, file)), file);
  }
  const extractedManifest = record(JSON.parse(await readFile(join(packageDirectory, 'package.json'), 'utf8')));
  assert.deepEqual(extractedManifest.dependencies, { typescript: record(manifest.dependencies).typescript });
  assert.deepEqual(extractedManifest.bin, { svega: './bin/svega' });
  await mkdir(join(packageDirectory, 'node_modules'));
  await symlink(join(project, 'node_modules', 'typescript'), join(packageDirectory, 'node_modules', 'typescript'), 'junction');
  const cliEnv = {
    ...env,
    SVEGA_CACHE_DIR: join(cache, 'svega'),
    SVEGA_CONFIG_DIR: join(home, '.config', 'svega'),
  };
  const cliPath = join(packageDirectory, 'bin', 'svega');
  const version = execFileSync(process.execPath, [cliPath, '--version'], {
    cwd: packageDirectory, env: cliEnv, encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL',
  }).trim();
  assert.equal(version, `svega ${String(extractedManifest.version)}`);
  const help = execFileSync(process.execPath, [cliPath, '--help'], {
    cwd: packageDirectory, env: cliEnv, encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL',
  });
  for (const command of ['init', 'doctor', 'status', 'check', 'pack', 'trust', 'task']) {
    assert.match(help, new RegExp(`\\b${command}\\b`), `Primary command missing from --help: ${command}`);
  }
});
