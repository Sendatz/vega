import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { resolveRepoStateDir } from './core/cache.js';
import { readModelRunSamples } from './core/economics-store.js';
import { tryExecGitSyncInProcess } from './core/git.js';
import { defaultWorkStorePath } from './core/work.js';

function git(cwd: string, ...args: string[]): string {
  const fast = tryExecGitSyncInProcess(cwd, args);
  if (fast !== undefined) return fast.trim();
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

const searchLimitTapProbe = `PATH=/usr/bin:/bin
if grep -Eq '^export const limit = [1-9][0-9]*;$' search.js; then
  printf "TAP version 13\\n# Subtest: search limit is a positive integer\\nok 1 - search limit is a positive integer\\n  ---\\n  duration_ms: 0.1\\n  type: 'test'\\n  ...\\n1..1\\n# tests 1\\n# suites 0\\n# pass 1\\n# fail 0\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n"
  exit 0
else
  printf "TAP version 13\\n# Subtest: search limit is a positive integer\\nnot ok 1 - search limit is a positive integer\\n  ---\\n  duration_ms: 0.1\\n  type: 'test'\\n  failureType: 'testCodeFailure'\\n  error: 'invalid limit'\\n  code: 'ERR_ASSERTION'\\n  ...\\n1..1\\n# tests 1\\n# suites 0\\n# pass 0\\n# fail 1\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n"
  exit 1
fi`;

function setupRepo(t: test.TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-task-identity-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const configDir = join(home, '.config', 'svega');
  for (const dir of [bin, configDir]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(configDir, 'agents.json'), JSON.stringify({
    version: 1,
    targets: [
      { id: 'cheap', harness: 'claude', costTier: 'low', model: 'vendor-small' },
      { id: 'strong', harness: 'codex', costTier: 'high', model: 'vendor-large' },
    ],
    strategy: { kind: 'fixed', target: 'strong' },
  }));
  initCommittedGitRepo(repo, { 'search.js': 'export const limit = 1;\n' }, 'init');
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
    PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
  };
  const succeed = async (...args: string[]) => {
    const result = await runCliInProcess(['--cwd', repo, '--home', home, ...args], { cwd: repo, env, timeoutMs: 60_000 });
    assert.equal(result.code, 0, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
    return result.stdout;
  };
  const storePath = () => defaultWorkStorePath(resolveRepoStateDir(join(repo, '.git'), env));
  const tasks = () => JSON.parse(readFileSync(storePath(), 'utf8'));
  const samplesPath = () => {
    const directory = join(root, 'cache', 'economics');
    const [file, ...others] = readdirSync(directory).filter((name) => name.endsWith('.jsonl'));
    assert.ok(file !== undefined && others.length === 0);
    return join(directory, file);
  };
  const persisted = () => readFileSync(samplesPath(), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const reviewable = async (id: string) => {
    const { binding } = tasks().items.find((item: { id: string }) => item.id === id);
    if (process.platform !== 'win32') {
      await succeed('task', 'reproduce', id, '--accept-passing-base', '--', '/bin/sh', '-c', searchLimitTapProbe);
    } else {
      await succeed('task', 'reproduce', id, '--accept-passing-base', '--', process.execPath, '-e', `
        require('node:test')('search limit is a positive integer', async () => {
          const { limit } = await import('./search.js');
          require('node:assert/strict').ok(Number.isInteger(limit) && limit > 0);
        });
      `);
    }
    writeFileSync(join(binding.worktreeRoot, 'search.js'), 'export const limit = 2;\n');
    writeFileSync(join(binding.worktreeRoot, 'search.test.js'), "import test from 'node:test';\ntest('search', () => {});\n");
    git(binding.worktreeRoot, 'add', '-A');
    git(binding.worktreeRoot, 'commit', '-m', 'update search');
    await succeed('task', 'run-checks', id);
  };
  const review = (id: string, decision: string) =>
    succeed('task', 'record-review', id, decision, '--by', 'strong', '--evidence', 'verified');
  return { succeed, storePath, tasks, samplesPath, persisted, reviewable, review };
}

const identity = ({ targetId, model, harness, passed }: { targetId?: unknown; model?: unknown; harness?: unknown; passed?: unknown }) =>
  ({ targetId, model, harness, passed });

for (const [decision, passed] of [['--pass', true], ['--fail', false]] as const) {
  test(`task record-review ${decision} keeps the declared harness and model`, async (t) => {
    const { succeed, persisted, samplesPath, reviewable, review } = setupRepo(t);
    await succeed('task', 'add', 'Update notes', '--change', '--owner', 'cheap', '--harness', 'devin', '--model', 'Vendor/Exact-Model-4.1');
    await reviewable('task-1');
    await review('task-1', decision);

    const expected = { targetId: 'cheap', model: 'Vendor/Exact-Model-4.1', harness: 'devin', passed };
    assert.deepEqual(persisted().map(identity), [expected]);
    assert.deepEqual((await readModelRunSamples(samplesPath())).map(identity), [expected]);
  });
}

test('task record-review keeps a model-only identity and invents none', async (t) => {
  const { succeed, persisted, samplesPath, reviewable, review } = setupRepo(t);
  await succeed('task', 'add', 'Update notes', '--change', '--owner', 'cheap', '--model', 'vendor-exact');
  await succeed('task', 'add', 'Update docs', '--change', '--owner', 'cheap');
  for (const id of ['task-1', 'task-2']) {
    await reviewable(id);
    await review(id, '--pass');
  }

  const expected = [
    { targetId: 'cheap', model: 'vendor-exact', harness: undefined, passed: true },
    { targetId: 'cheap', model: undefined, harness: undefined, passed: true },
  ];
  assert.deepEqual(persisted().map(identity), expected);
  assert.deepEqual((await readModelRunSamples(samplesPath())).map(identity), expected);
  assert.deepEqual(persisted().map((sample) => [Object.hasOwn(sample, 'model'), Object.hasOwn(sample, 'harness')]),
    [[true, false], [false, false]]);
});

test('task record-review records no identity for legacy task model labels and keeps the task', async (t) => {
  const { succeed, storePath, tasks, persisted, samplesPath, reviewable, review } = setupRepo(t);
  const labels = ['sonnet', 'codex'];
  for (const [index] of labels.entries()) {
    await succeed('task', 'add', `Update notes ${index}`, '--change', '--owner', 'cheap');
    await reviewable(`task-${index + 1}`);
  }
  const legacy = tasks();
  for (const [index, label] of labels.entries()) legacy.items[index].model = label;
  writeFileSync(storePath(), JSON.stringify(legacy));
  for (const [index] of labels.entries()) await review(`task-${index + 1}`, '--pass');

  const expected = { targetId: 'cheap', model: undefined, harness: undefined, passed: true };
  assert.deepEqual(persisted().map(identity), [expected, expected]);
  assert.deepEqual(persisted().map((sample) => Object.hasOwn(sample, 'model')), [false, false]);
  assert.deepEqual((await readModelRunSamples(samplesPath())).map(identity), [expected, expected]);
  assert.deepEqual(tasks().items.map((item: { model?: string }) => item.model), labels);
});
