import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseWaveTasks } from './cli-wave-tasks.js';
import { partitionTaskWaves } from './core/task-wave-planner.js';

const parse = (input: unknown) => parseWaveTasks(JSON.stringify(input));
const plan = (input: unknown): string[][] => partitionTaskWaves(parse(input)).map(({ tasks }) => tasks.map(({ id }) => id));

const seven = (extra: (index: number) => Record<string, unknown>) =>
  Array.from({ length: 7 }, (_, index) => ({ id: `t${index + 1}`, ownedPaths: [`src/f${index + 1}.ts`], ...extra(index) }));
const ids = Array.from({ length: 7 }, (_, index) => `t${index + 1}`);
const oneWave = [ids];
const sevenWaves = ids.map((id) => [id]);

const rows: readonly (readonly [string, unknown, string[][]])[] = [
  ['W1 seven tasks on different paths share one wave', seven(() => ({})), oneWave],
  ['W2 seven tasks with one shared resource take seven waves', seven(() => ({ resources: ['shared'] })), sevenWaves],
  ['W3 seven tasks with one shared feature take seven waves', seven(() => ({ features: ['billing'] })), sevenWaves],
  ['W4 seven tasks on the same path take seven waves', seven(() => ({ ownedPaths: ['src/same.ts'] })), sevenWaves],
  ['W5 different resources do not separate tasks', seven((index) => ({ resources: [`r${index}`] })), oneWave],
  ['W6 empty feature and resource lists separate nothing', seven(() => ({ features: [], resources: [] })), oneWave],
  ['W7 features are not case-folded', [
    { id: 'one', ownedPaths: ['a.ts'], features: ['Billing'] }, { id: 'two', ownedPaths: ['b.ts'], features: ['billing'] }], [['one', 'two']]],
  ['W8 resources are not trimmed', [
    { id: 'one', ownedPaths: ['a.ts'], resources: [' shared'] }, { id: 'two', ownedPaths: ['b.ts'], resources: ['shared'] }], [['one', 'two']]],
  ['W9 a feature and a resource with the same name do not collide', [
    { id: 'one', ownedPaths: ['a.ts'], features: ['db'] }, { id: 'two', ownedPaths: ['b.ts'], resources: ['db'] }], [['one', 'two']]],
];

for (const [name, input, expected] of rows) {
  test(name, () => assert.deepEqual(plan(input), expected));
}

test('W10 the declared lists are kept as given, after dependsOn, and absent lists add no key', () => {
  const result = parse([
    { resources: ['z', 'a', 'a'], features: ['b', 'B'], dependsOn: [], ownedPaths: ['a.ts'], id: 'one' },
    { id: 'two', ownedPaths: ['b.ts'] },
    { id: 'three', ownedPaths: ['c.ts'], features: [] },
  ]);
  assert.deepEqual(result, [
    { id: 'one', paths: ['a.ts'], dependsOn: [], features: ['b', 'B'], resources: ['z', 'a', 'a'] },
    { id: 'two', paths: ['b.ts'] },
    { id: 'three', paths: ['c.ts'], features: [] },
  ]);
  assert.deepEqual(result.map((task) => Object.keys(task)), [['id', 'paths', 'dependsOn', 'features', 'resources'], ['id', 'paths'], ['id', 'paths', 'features']]);
});

const rejected: readonly (readonly [string, unknown, string])[] = [
  ['X1 features given as a string', [{ id: 'one', ownedPaths: [], features: 'shared' }], 'Task 1 needs features as an array of strings'],
  ['X2 resources holding a number', [{ id: 'one', ownedPaths: [], resources: [1] }], 'Task 1 needs resources as an array of strings'],
  ['X3 features null', [{ id: 'one', ownedPaths: [], features: null }], 'Task 1 needs features as an array of strings'],
  ['X4 resources as an object in the second task', [{ id: 'a', ownedPaths: [] }, { id: 'b', ownedPaths: [], resources: { shared: true } }],
    'Task 2 needs resources as an array of strings'],
  ['X5 dependsOn is checked before features', [{ id: 'one', ownedPaths: [], dependsOn: 'x', features: 'y' }],
    'Task 1 needs dependsOn as an array of strings'],
  ['X6 features are checked before resources', [{ id: 'one', ownedPaths: [], features: 'y', resources: 'z' }],
    'Task 1 needs features as an array of strings'],
];

for (const [name, input, message] of rejected) {
  test(name, () => assert.throws(() => parse(input), { message }));
}

const refusedByPlanner: readonly (readonly [string, unknown, string])[] = [
  ['X7 an empty feature name', [{ id: 'one', ownedPaths: ['a.ts'], features: [''] }], 'Task one declares a blank feature or resource'],
  ['X8 a blank resource name', [{ id: 'one', ownedPaths: ['a.ts'], resources: ['  '] }], 'Task one declares a blank feature or resource'],
  ['X9 an unknown dependency next to a shared resource', [{ id: 'one', ownedPaths: ['a.ts'], resources: ['s'], dependsOn: ['missing'] }],
    'Task one depends on unknown task: missing'],
  ['X10 a dependency cycle between tasks sharing a feature', [
    { id: 'one', ownedPaths: ['a.ts'], features: ['f'], dependsOn: ['two'] }, { id: 'two', ownedPaths: ['b.ts'], features: ['f'], dependsOn: ['one'] }],
    'Task dependency cycle blocks: one, two'],
];

for (const [name, input, message] of refusedByPlanner) {
  test(name, () => assert.throws(() => plan(input), { message }));
}

const cli = fileURLToPath(new URL('./cli.js', import.meta.url));

function svega(t: test.TestContext, input: unknown, ...flags: string[]) {
  const root = mkdtempSync(join(tmpdir(), 'svega-wave-shared-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = {
    ...process.env, HOME: join(root, 'home'), XDG_CONFIG_HOME: join(root, 'config'), XDG_CACHE_HOME: join(root, 'xdg-cache'), SVEGA_CACHE_DIR: join(root, 'cache'),
  };
  const result = spawnSync(process.execPath, [cli, 'task', 'plan-waves', '--tasks', '-', ...flags], { cwd: root, env, input: JSON.stringify(input), encoding: 'utf8' });
  assert.equal(result.signal, null);
  assert.equal(typeof result.status, 'number');
  assert.deepEqual(readdirSync(root), []);
  return result;
}

test('C1 the CLI plans the roadmap example in two waves', (t) => {
  const result = svega(t, [{ id: 'one', ownedPaths: ['src/a.ts'], resources: ['shared'] }, { id: 'two', ownedPaths: ['src/b.ts'], resources: ['shared'] }]);
  assert.equal(result.stderr, '');
  assert.equal(result.status, 0);
  assert.equal(result.stdout, 'Wave 1: one\nWave 2: two\n');
});

test('C2 the CLI refuses features that are not an array before planning', (t) => {
  const result = svega(t, [{ id: 'one', ownedPaths: [], features: 'shared' }], '--json');
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'svega: Task 1 needs features as an array of strings\n');
});

test('planning a parsed mutable task list keeps its shared inputs intact', () => {
  const tasks = parse([{ id: 'a', ownedPaths: ['a'], resources: ['db'], features: ['a'] },
    { id: 'b', ownedPaths: ['b'], resources: ['db'], features: ['b'] }]);
  const copy = structuredClone(tasks);
  assert.equal(partitionTaskWaves(tasks).length, 2);
  assert.deepEqual(tasks, copy);
});
