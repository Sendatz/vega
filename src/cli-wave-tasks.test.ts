import assert from 'node:assert/strict';
import test from 'node:test';
import { parseWaveTasks } from './cli-wave-tasks.js';

const parse = (input: unknown): unknown => parseWaveTasks(typeof input === 'string' ? input : JSON.stringify(input));

test('P1 tasks become planner inputs in input order with paths and only given dependencies', () => {
  const result = parseWaveTasks(JSON.stringify([
    { id: 'b', ownedPaths: ['src/b.ts'], dependsOn: ['a'] },
    { id: 'a', ownedPaths: ['src/a.ts'] },
  ]));
  assert.deepEqual(result, [{ id: 'b', paths: ['src/b.ts'], dependsOn: ['a'] }, { id: 'a', paths: ['src/a.ts'] }]);
  assert.deepEqual(result.map((task) => Object.keys(task)), [['id', 'paths', 'dependsOn'], ['id', 'paths']]);
});

test('P2 a { tasks } wrapper is read like a bare array', () => {
  assert.deepEqual(parse({ tasks: [{ id: 'a', ownedPaths: [] }] }), [{ id: 'a', paths: [] }]);
});

test('P3 an empty list gives no tasks', () => {
  assert.deepEqual(parse([]), []);
});

test('P4 ids and paths are kept as written', () => {
  assert.deepEqual(parse([{ id: ' a ', ownedPaths: ['./src\\a.ts', 'SRC/B.ts'], dependsOn: [' b'] }]),
    [{ id: ' a ', paths: ['./src\\a.ts', 'SRC/B.ts'], dependsOn: [' b'] }]);
});

test('P5 fields the parser does not read are not copied', () => {
  assert.deepEqual(parse([{ id: 'a', ownedPaths: ['a.ts'], title: 'x', owner: 'y' }]), [{ id: 'a', paths: ['a.ts'] }]);
});

test('P6 duplicate ids, unknown and circular dependencies are left to the planner', () => {
  const tasks = [
    { id: 'a', ownedPaths: [], dependsOn: ['missing'] }, { id: 'a', ownedPaths: [] },
    { id: 'b', ownedPaths: [], dependsOn: ['c'] }, { id: 'c', ownedPaths: [], dependsOn: ['b'] },
  ];
  assert.equal((parse(tasks) as unknown[]).length, 4);
});

const rejected: readonly (readonly [string, unknown, string | RegExp])[] = [
  ['R1 text that is not JSON', '{not json', /^Invalid JSON in --tasks input: /],
  ['R2 an object without tasks', { items: [] }, '--tasks input must be a JSON array of tasks or { "tasks": [...] }'],
  ['R3 a tasks value that is not an array', { tasks: 'a' }, '--tasks input must be a JSON array of tasks or { "tasks": [...] }'],
  ['R4 a task that is null', [null], 'Task 1 must be an object'],
  ['R5 a task that is an array', [[]], 'Task 1 must be an object'],
  ['R6 a blank id in the second task', [{ id: 'a', ownedPaths: [] }, { id: ' ', ownedPaths: [] }], 'Task 2 needs a non-empty string id'],
  ['R7 an id that is a number', [{ id: 5, ownedPaths: [] }], 'Task 1 needs a non-empty string id'],
  ['R8 missing ownedPaths', [{ id: 'a' }], 'Task 1 needs ownedPaths as an array of strings'],
  ['R9 ownedPaths given as a string', [{ id: 'a', ownedPaths: 'a.ts' }], 'Task 1 needs ownedPaths as an array of strings'],
  ['R10 ownedPaths holding a number', [{ id: 'a', ownedPaths: [1] }], 'Task 1 needs ownedPaths as an array of strings'],
  ['R11 dependsOn given as a string', [{ id: 'a', ownedPaths: [], dependsOn: 'b' }], 'Task 1 needs dependsOn as an array of strings'],
  ['R12 dependsOn null', [{ id: 'a', ownedPaths: [], dependsOn: null }], 'Task 1 needs dependsOn as an array of strings'],
  ['R13 the id is checked before ownedPaths', [{ id: '', ownedPaths: 1 }], 'Task 1 needs a non-empty string id'],
  ['R14 ownedPaths is checked before dependsOn', [{ id: 'a', ownedPaths: 1, dependsOn: 2 }], 'Task 1 needs ownedPaths as an array of strings'],
  ['R15 the first invalid task is reported', [{ id: 'a' }, null], 'Task 1 needs ownedPaths as an array of strings'],
];

for (const [name, input, message] of rejected) {
  test(name, () => assert.throws(() => parse(input), { message }));
}
