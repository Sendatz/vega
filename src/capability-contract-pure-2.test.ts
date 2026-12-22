import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { test } from 'node:test';
import { fixture, writePack } from './capability-contract.test.fixture.js';
import { ensureDir, resolveCacheRoot } from './core/cache.js';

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
