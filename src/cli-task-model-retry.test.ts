import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { defaultWorkStorePath } from './core/work.js';
import type { WorkItem, WorkStore } from './types.js';
import { makeFixture, type RepoFixture } from './work-cli.test.fixture.js';

const A = { model: 'vendor-small', harness: 'claude' };
const B = { model: 'vendor-large', harness: 'codex' };
const flags = ({ model, harness }: typeof A) => ['--harness', harness, '--model', model];

const storeText = (fx: RepoFixture) => readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8');

function task(fx: RepoFixture): WorkItem {
  const [item] = (JSON.parse(storeText(fx)) as { readonly items: readonly WorkItem[] }).items;
  assert.ok(item);
  return item;
}

const identity = ({ model, harness }: { readonly model?: string; readonly harness?: string }) => ({ model, harness });

const declared = (pair: typeof A) => ({ kind: 'declared', ...pair });

const gateEvents = (item: WorkItem) => item.history.filter((event) => event.cause === 'gate');

function commit(fx: RepoFixture, content: string): void {
  const { worktreeRoot } = task(fx).binding;
  writeFileSync(join(worktreeRoot, 'app.txt'), content);
  fx.git(worktreeRoot, 'add', '.');
  fx.git(worktreeRoot, 'commit', '-m', 'edit');
}

const appTest = [
  "import assert from 'node:assert/strict';",
  "import { readFileSync, writeFileSync } from 'node:fs';",
  "import test from 'node:test';",
  "test('app.txt holds an accepted value', () => assert.ok(['v1\\n', 'good\\n'].includes(readFileSync('app.txt', 'utf8'))));",
].join('\n');

const appShellProbe = `PATH=/usr/bin:/bin
if grep -Eq '^(v1|good)$' app.txt; then
  printf "TAP version 13\\n# Subtest: app.txt holds an accepted value\\nok 1 - app.txt holds an accepted value\\n  ---\\n  duration_ms: 0.1\\n  type: 'test'\\n  ...\\n1..1\\n# tests 1\\n# suites 0\\n# pass 1\\n# fail 0\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n"
  exit 0
else
  printf "TAP version 13\\n# Subtest: app.txt holds an accepted value\\nnot ok 1 - app.txt holds an accepted value\\n  ---\\n  duration_ms: 0.1\\n  type: 'test'\\n  failureType: 'testCodeFailure'\\n  error: 'unexpected app.txt'\\n  code: 'ERR_ASSERTION'\\n  ...\\n1..1\\n# tests 1\\n# suites 0\\n# pass 0\\n# fail 1\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n"
  exit 1
fi`;

async function candidate(t: test.TestContext, probe?: readonly string[]): Promise<RepoFixture> {
  const fx = makeFixture(t);
  const added = await fx.run(['task', 'add', 'Update app', '--owner', 'ana', ...flags(A)]);
  assert.equal(added.code, 0, added.stderr);
  const reproArgs = probe === undefined && process.platform !== 'win32'
    ? ['/bin/sh', '-c', appShellProbe]
    : [process.execPath, '--test-reporter=tap', '--input-type=module', '-e', ...(probe ?? [appTest])];
  const reproduced = await fx.run(['task', 'reproduce', 'task-1', '--accept-passing-base', '--', ...reproArgs]);
  assert.equal(reproduced.code, 0, reproduced.stderr);
  commit(fx, 'bad\n');
  return fx;
}

const rejected: readonly (readonly [readonly string[], RegExp])[] = [
  [['--model', B.model], /--harness and --model together/],
  [['--harness', B.harness], /--harness and --model together/],
  [['--model=', '--harness', B.harness], /--model/],
  [['--model', 'sonnet', '--harness', B.harness], /--model/],
  [['--model', B.model, '--harness', 'nope'], /Unknown agent harness/],
  [['--model', B.model, '--harness='], /Unknown agent harness/],
  [[...flags(B), '--model', B.model], /--model may be given only once/],
  [[`--model=${A.model}`, ...flags(B)], /--model may be given only once/],
  [[...flags(B), `--harness=${B.harness}`], /--harness may be given only once/],
  [['--model', B.model, '--harness'], /--harness/],
];

test('run-checks refuses a bad declaration without mutation', async (t) => {
  const fx = await candidate(t);
  const before = storeText(fx);

  for (const command of [['task', 'run-checks'], ['work', 'run-checks'], ['work', 'gate']]) {
    for (const [extra, message] of rejected) {
      const result = await fx.run([...command, 'task-1', ...extra]);
      const label = [...command, ...extra].join(' ');
      assert.equal(result.code, 1, label);
      assert.match(result.stderr, message, label);
      assert.equal(storeText(fx), before, label);
    }
  }

  for (const action of [['status'], ['next'], ['record-review', 'task-1'], ['stop', 'task-1']]) {
    for (const flag of ['--model', '--harness']) {
      const result = await fx.run(['task', ...action, flag, B.model]);
      assert.match(result.stderr, new RegExp(`Unknown option '${flag}'`), `${action.join(' ')} ${flag}`);
    }
  }
  assert.equal(storeText(fx), before);
});

test('run-checks without a declaration keeps the stored identity', async (t) => {
  const fx = await candidate(t);
  commit(fx, 'good\n');

  const result = await fx.run(['task', 'run-checks', 'task-1']);

  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(identity(task(fx)), A);
  assert.deepEqual(gateEvents(task(fx)).map((event) => event.implementation), [declared(A)]);
});

test('a redeclaration that waits for capacity writes nothing and starts no process', async (t) => {
  const marker = `${appTest}\nif (process.argv[1]) writeFileSync(process.argv[1], 'started');`;
  const scratch = makeFixture(t).root;
  const started = join(scratch, 'started');
  const fx = await candidate(t, [marker, started]);
  commit(fx, 'good\n');
  rmSync(started);
  const storePath = defaultWorkStorePath(fx.stateDir());
  const store = JSON.parse(storeText(fx)) as WorkStore;
  const activeRun = { kind: 'gate', pid: process.pid, token: 'other', startedAt: new Date().toISOString() } as const;
  writeFileSync(storePath, JSON.stringify({ ...store, items: [...store.items, { ...task(fx), id: 'task-2', activeRun }] }));
  const before = storeText(fx);

  for (const command of [['task', 'run-checks'], ['work', 'run-checks'], ['work', 'gate']]) {
    const waiting = await fx.run([...command, 'task-1', ...flags(B), '--json']);
    const label = command.join(' ');
    assert.equal(waiting.code, 1, `${label}: ${waiting.stderr}`);
    assert.deepEqual(JSON.parse(waiting.stdout).blockingTasks, ['task-2'], label);
    assert.equal(storeText(fx), before, label);
    assert.equal(existsSync(started), false, label);
  }

  writeFileSync(storePath, JSON.stringify(store));
  const admitted = await fx.run(['work', 'gate', 'task-1', ...flags(B)]);
  assert.equal(admitted.code, 0, admitted.stderr);
  assert.equal(existsSync(started), true);
  assert.deepEqual(identity(task(fx)), B);
});

test('a changed retry records the new pair and a passed candidate cannot be redeclared', async (t) => {
  const fx = await candidate(t);

  const failed = await fx.run(['task', 'run-checks', 'task-1', ...flags(A)]);
  assert.equal(failed.code, 1, failed.stderr);
  assert.match(failed.stdout, /Checks failed/);
  const [first] = gateEvents(task(fx));
  assert.equal(task(fx).stage, 'in-progress');

  commit(fx, 'good\n');
  const passed = await fx.run(['work', 'run-checks', 'task-1', `--harness=${B.harness}`, `--model=${B.model}`]);
  assert.equal(passed.code, 0, passed.stderr);
  assert.match(passed.stdout, /Independent reviewer instructions/);
  assert.match(passed.stdout, /task record-review task-1 --pass/);

  const item = task(fx);
  assert.equal(item.stage, 'checks-passed');
  assert.equal(item.ownerId, 'ana');
  assert.deepEqual(identity(item), B);
  assert.deepEqual(gateEvents(item)[0], first);
  assert.deepEqual(gateEvents(item).map((event) => event.implementation), [declared(A), declared(B)]);

  const before = storeText(fx);
  for (const pair of [A, B]) {
    const again = await fx.run(['task', 'run-checks', 'task-1', ...flags(pair)]);
    assert.equal(again.code, 1);
    assert.match(again.stderr, /only while task-1 is in progress/i);
    assert.equal(storeText(fx), before);
  }

  const reviewed = await fx.run(['task', 'record-review', 'task-1', '--pass', '--by', 'ben', '--evidence', 'read app.txt']);
  assert.equal(reviewed.code, 0, reviewed.stderr);
  const verdict = task(fx).history.findLast((event) => event.cause === 'verdict');
  assert.deepEqual(verdict?.implementation, declared(B));
});
