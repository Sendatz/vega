import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { recordAutomationHold, resolveAutomationHold } from './core/automation-hold.js';
import { resolveRepoStateDir } from './core/cache.js';

const cli = fileURLToPath(new URL('./cli.js', import.meta.url));

function fixture(t: test.TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-cli-holds-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const cache = join(root, 'cache');
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('SVEGA_'))),
    HOME: home, SVEGA_CACHE_DIR: cache, GIT_CONFIG_GLOBAL: join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1',
  };
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { env });
  const dir = join(resolveRepoStateDir(join(repo, '.git'), env), 'automation');
  const run = (args: readonly string[], extra: NodeJS.ProcessEnv = {}) => spawnSync(
    process.execPath, [cli, '--home', home, ...args], { cwd: repo, env: { ...env, ...extra }, encoding: 'utf8', timeout: 60_000 },
  );
  const list = () => {
    const result = run(['pr', 'list-holds', '--json']);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout) as unknown;
  };
  return { cache, dir, run, list };
}

async function seed(dir: string) {
  const revision = 'a'.repeat(40);
  const app = await recordAutomationHold(dir, { revision, featureId: 'app', reason: 'feature', policyDigest: 'b'.repeat(64) });
  const release = await recordAutomationHold(dir, { revision, featureId: '@release', reason: 'release', policyDigest: 'c'.repeat(64) });
  return { app, release };
}

function snapshot(dir: string) {
  return readdirSync(dir, { recursive: true, withFileTypes: true }).map((entry) => {
    const path = join(entry.parentPath, entry.name);
    return [path, entry.isFile() ? readFileSync(path) : null] as const;
  }).sort(([a], [b]) => a.localeCompare(b));
}

test('pr list-holds leaves an empty cache absent and rejects unrelated arguments', (t) => {
  const task = fixture(t);
  assert.deepEqual(task.list(), { holds: [] });
  assert.equal(task.run(['pr', 'list-holds']).stdout.trim(), 'No active automation holds.');
  for (const arg of ['--pr=42', '--record-holds', '--expected-check=build', '--id=x', 'extra']) {
    const result = task.run(['pr', 'list-holds', arg]);
    assert.equal(result.status, 1, arg);
    assert.match(result.stderr, arg === 'extra' ? /Unexpected argument/ : /Unknown option/);
  }
  assert.equal(existsSync(task.cache), false);
});

test('pr list-holds shows both active records without changing their bytes and reports corruption', async (t) => {
  const task = fixture(t);
  const { app, release } = await seed(task.dir);
  const before = snapshot(task.cache);
  const holds = [app, release].sort((a, b) => a.id.localeCompare(b.id));
  assert.deepEqual(task.list(), { holds });
  const text = task.run(['pr', 'list-holds']);
  assert.equal(text.status, 0, text.stderr);
  assert.deepEqual(text.stdout.trim().split('\n'), holds.map((h) => [h.id, h.featureId, h.reason, h.revision].join(' ')));
  assert.deepEqual(snapshot(task.cache), before);

  writeFileSync(join(task.dir, 'holds', app.id + '.json'), '{}');
  const broken = snapshot(task.cache);
  const result = task.run(['pr', 'list-holds', '--json']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Corrupt automation hold/);
  assert.equal(result.stdout, '');
  assert.deepEqual(snapshot(task.cache), broken);
});

test('pr list-holds stays read-only when one hold is resolved', async (t) => {
  const task = fixture(t);
  const { app, release } = await seed(task.dir);
  await resolveAutomationHold(task.dir, app.id, 'operator', 'resolved');
  const before = snapshot(task.cache);
  const expectedText = `${release.id} ${release.featureId} ${release.reason} ${release.revision}`;

  const text = task.run(['pr', 'list-holds']);
  assert.equal(text.status, 0, text.stderr);
  assert.equal(text.stdout.trim(), expectedText);
  assert.deepEqual(snapshot(task.cache), before);

  const json = task.run(['pr', 'list-holds', '--json']);
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout) as unknown, { holds: [release] });
  assert.deepEqual(snapshot(task.cache), before);
});

test('pr list-holds leaves an absent empty cache absent in both modes', (t) => {
  const task = fixture(t);

  const text = task.run(['pr', 'list-holds']);
  assert.equal(text.status, 0, text.stderr);
  assert.equal(text.stdout.trim(), 'No active automation holds.');
  assert.equal(text.stderr, '');
  assert.equal(existsSync(task.cache), false);

  const json = task.run(['pr', 'list-holds', '--json']);
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout) as unknown, { holds: [] });
  assert.equal(json.stderr, '');
  assert.equal(existsSync(task.cache), false);
});

test('pr list-holds rejects unrelated arguments without changing an existing store in both modes', async (t) => {
  const task = fixture(t);
  await seed(task.dir);
  const before = snapshot(task.cache);

  for (const mode of [[], ['--json']]) {
    for (const argument of ['extra', '--record-holds']) {
      const result = task.run(['pr', 'list-holds', ...mode, argument]);
      assert.equal(result.status, 1, `${mode.join(' ')} ${argument}`);
      assert.match(result.stderr, argument === 'extra' ? /Unexpected argument/ : /Unknown option/);
      assert.deepEqual(snapshot(task.cache), before);
    }
  }
});

test('pr list-holds reports corruption in both modes without changing an existing store', async (t) => {
  const task = fixture(t);
  const { app } = await seed(task.dir);
  writeFileSync(join(task.dir, 'holds', app.id + '.json'), '{}');
  const before = snapshot(task.cache);

  for (const mode of [[], ['--json']]) {
    const result = task.run(['pr', 'list-holds', ...mode]);
    assert.equal(result.status, 1, mode.join(' '));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Corrupt automation hold/);
    assert.deepEqual(snapshot(task.cache), before);
  }
});
