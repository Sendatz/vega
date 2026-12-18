import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { resolveRepoStateDir } from './core/cache.js';
import { executionCostsPath } from './core/execution-path.js';
import { acquireLock, releaseLock } from './core/lock.js';

const record = {
  runId: 'run', jobId: 'job', attempt: 0, phase: 'implementation', executionId: 'exec', source: 'marker-source',
  durationMs: 10, model: { observed: 'model-a', harness: 'claude' }, charge: { kind: 'measured', usd: 0.25 },
};

function setup(t: test.TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega execution lock é ')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const config = join(home, '.config', 'svega');
  const cacheRoot = join(root, 'cache');
  const repo = join(root, 'repo');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: cacheRoot,
  };
  mkdirSync(config, { recursive: true });
  initCommittedGitRepo(repo, {});
  const agents = (...args: string[]) => runCliInProcess(
    ['agents', ...args, '--cwd', repo, '--home', home], { cwd: repo, env });
  const input = (value: unknown, name: string) => {
    writeFileSync(join(repo, name), JSON.stringify(value));
    return name;
  };
  const storePath = () => executionCostsPath(cacheRoot,
    basename(dirname(resolveRepoStateDir(join(repo, '.git'), env))));
  return { config, agents, input, storePath };
}

async function withHeldConfigLock(
  t: test.TestContext,
  run: (fixture: ReturnType<typeof setup>) => Promise<void>,
): Promise<void> {
  const fixture = setup(t);
  const lock = await acquireLock(join(fixture.config, 'locks'), 'cli-config');
  try {
    await run(fixture);
  } finally {
    await releaseLock(lock);
  }
}

test('record-execution saves simultaneous observations while the configuration lock is held', async (t) => {
  await withHeldConfigLock(t, async ({ agents, input, storePath }) => {
    const rows = [record, { ...record, executionId: 'exec-2' }];
    const results = await Promise.all(rows.map((row) =>
      agents('record-execution', input(row, `${row.executionId}.json`))));

    for (const result of results) {
      assert.deepEqual(
        { status: result.status, stdout: result.stdout, stderr: result.stderr },
        { status: 0, stdout: 'Execution cost recorded\n', stderr: '' });
    }
    const stored = JSON.parse(readFileSync(storePath(), 'utf8')) as (typeof record)[];
    assert.deepEqual(stored.sort((left, right) => left.executionId.localeCompare(right.executionId)), rows);

    const before = { content: readFileSync(storePath(), 'utf8'), inode: statSync(storePath()).ino };
    const replay = await agents('record-execution', 'exec.json');
    assert.equal(replay.status, 0, replay.stderr);
    assert.equal(replay.stdout, 'Execution cost already recorded\n');
    const conflict = await agents('record-execution', input({ ...record, durationMs: 11 }, 'conflict.json'));
    assert.equal(conflict.status, 1);
    assert.match(conflict.stderr, /conflicts with a recorded observation/);
    assert.equal(readFileSync(storePath(), 'utf8'), before.content);
    assert.equal(statSync(storePath()).ino, before.inode);
  });
});

test('an agents configuration write is still refused while the configuration lock is held', async (t) => {
  await withHeldConfigLock(t, async ({ config, agents }) => {
    const path = join(config, 'agents.json');
    const original = '{ "marker": "unchanged" }\n';
    writeFileSync(path, original);

    const result = await agents('set-weights', 'first:1,second:1');

    assert.equal(result.status, 1);
    assert.match(result.stderr, /Lock cli-config is held by PID /);
    assert.equal(readFileSync(path, 'utf8'), original);
  });
});
