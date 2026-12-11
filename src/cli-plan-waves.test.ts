import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./cli.js', import.meta.url));

function sandbox(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'svega-plan-waves-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: join(root, 'home'),
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_CACHE_HOME: join(root, 'xdg-cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
  };
  const run = (args: readonly string[], stdin = '') => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [cli, 'task', 'plan-waves', ...args],
      { cwd: root, env, input: stdin, encoding: 'utf8' });
    return { code: status, stdout, stderr };
  };
  const plan = (input: unknown, ...flags: string[]) => {
    writeFileSync(join(root, 'tasks.json'), typeof input === 'string' ? input : JSON.stringify(input));
    return run(['--tasks', 'tasks.json', ...flags]);
  };
  return { root, run, plan };
}

test('plan-waves places non-overlapping tasks in the first wave', (t) => {
  const { plan } = sandbox(t);
  const result = plan([
    { id: 'task-a', ownedPaths: ['src/core'] },
    { id: 'task-b', ownedPaths: ['src/runners'] },
  ]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, 'Wave 1: task-a, task-b\n');
});

test('plan-waves splits a directory and a file inside it across waves', (t) => {
  const { plan } = sandbox(t);
  const result = plan([
    { id: 'task-a', ownedPaths: ['src/core'] },
    { id: 'task-b', ownedPaths: ['src/core/landing.ts'] },
  ]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, 'Wave 1: task-a\nWave 2: task-b\n');
});

test('plan-waves orders dependent tasks after their dependencies', (t) => {
  const { plan } = sandbox(t);
  const result = plan({
    tasks: [
      { id: 'task-c', ownedPaths: ['c.ts'], dependsOn: ['task-b'] },
      { id: 'task-b', ownedPaths: ['b.ts'], dependsOn: ['task-a'] },
      { id: 'task-a', ownedPaths: ['a.ts'] },
    ],
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, 'Wave 1: task-a\nWave 2: task-b\nWave 3: task-c\n');
});

test('plan-waves isolates a task with no owned paths', (t) => {
  const { plan } = sandbox(t);
  const result = plan([
    { id: 'task-a', ownedPaths: ['a.ts'] },
    { id: 'unknown-scope', ownedPaths: [] },
    { id: 'task-b', ownedPaths: ['b.ts'] },
  ]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, 'Wave 1: task-a, task-b\nWave 2: unknown-scope\n');
});

test('plan-waves --json prints the planner waves', (t) => {
  const { plan } = sandbox(t);
  const result = plan([
    { id: 'task-a', ownedPaths: ['a.ts'] },
    { id: 'task-b', ownedPaths: ['b.ts'], dependsOn: ['task-a'] },
  ], '--json');
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    waves: [
      { waveIndex: 0, tasks: [{ id: 'task-a', paths: ['a.ts'] }] },
      { waveIndex: 1, tasks: [{ id: 'task-b', paths: ['b.ts'], dependsOn: ['task-a'] }] },
    ],
  });
});

test('plan-waves reads stdin outside a Git repository without writing state', (t) => {
  const { root, run } = sandbox(t);
  const result = run(['--tasks', '-'], JSON.stringify([{ id: 'task-a', ownedPaths: ['a.ts'] }]));
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, 'Wave 1: task-a\n');
  assert.deepEqual(readdirSync(root), []);
  assert.equal(existsSync(join(root, 'cache')), false);
});

test('plan-waves reports an empty task list', (t) => {
  const { plan } = sandbox(t);
  const result = plan([]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, 'No tasks to plan\n');
});

test('plan-waves fails with a clear message on invalid input', (t) => {
  const { plan, run } = sandbox(t);
  const cases: readonly (readonly [unknown, RegExp])[] = [
    ['{not json', /Invalid JSON in --tasks input/],
    [{ items: [] }, /must be a JSON array of tasks/],
    [[null], /Task 1 must be an object/],
    [[{ id: ' ', ownedPaths: [] }], /Task 1 needs a non-empty string id/],
    [[{ id: 'task-a' }], /Task 1 needs ownedPaths as an array of strings/],
    [[{ id: 'task-a', ownedPaths: [1] }], /Task 1 needs ownedPaths as an array of strings/],
    [[{ id: 'task-a', ownedPaths: [], dependsOn: 'task-b' }], /Task 1 needs dependsOn as an array of strings/],
    [[{ id: 'task-a', ownedPaths: [] }, { id: 'task-a', ownedPaths: [] }], /Duplicate task id: task-a/],
    [[{ id: 'task-a', ownedPaths: [], dependsOn: ['missing'] }], /depends on unknown task: missing/],
    [[
      { id: 'task-a', ownedPaths: [], dependsOn: ['task-b'] },
      { id: 'task-b', ownedPaths: [], dependsOn: ['task-a'] },
    ], /Task dependency cycle blocks: task-a, task-b/],
  ];
  for (const [input, message] of cases) {
    const result = plan(input);
    assert.notEqual(result.code, 0, String(message));
    assert.match(result.stderr, message);
  }
  const missingFlag = run([]);
  assert.notEqual(missingFlag.code, 0);
  assert.match(missingFlag.stderr, /--tasks/);
});
