import assert from 'node:assert/strict';
import test from 'node:test';
import { partitionTaskWaves, type WaveTaskInput } from './task-wave-planner.js';

function waveIds(tasks: readonly WaveTaskInput[]): string[][] {
  return partitionTaskWaves(tasks).map((wave) => wave.tasks.map((task) => task.id));
}

test('disjoint files share one wave', () => {
  assert.deepEqual(waveIds([{ id: 'a', paths: ['src/a.ts'] }, { id: 'b', paths: ['src/b.ts'] }]), [['a', 'b']]);
});

test('an identical file splits tasks into two waves', () => {
  assert.deepEqual(waveIds([{ id: 'a', paths: ['src/a.ts'] }, { id: 'b', paths: ['src/a.ts'] }]), [['a'], ['b']]);
});

test('a directory prefix conflicts with a file inside it', () => {
  assert.deepEqual(waveIds([{ id: 'dir', paths: ['src/core/'] }, { id: 'file', paths: ['src/core/a.ts'] }]), [['dir'], ['file']]);
});

test('sibling directories share one wave', () => {
  assert.deepEqual(waveIds([{ id: 'core', paths: ['src/core/'] }, { id: 'runners', paths: ['src/runners/'] }]), [['core', 'runners']]);
});

test('an unscoped task runs alone while scoped tasks still pack together', () => {
  assert.deepEqual(
    waveIds([{ id: 'a', paths: ['src/a.ts'] }, { id: 'omitted' }, { id: 'empty', paths: [] }, { id: 'b', paths: ['src/b.ts'] }]),
    [['a', 'b'], ['omitted'], ['empty']],
  );
});

test('empty input yields no waves', () => {
  assert.deepEqual(partitionTaskWaves([]), []);
});

test('paths are normalized before comparison', () => {
  assert.deepEqual(waveIds([{ id: 'a', paths: ['./src/a.ts'] }, { id: 'b', paths: ['src/a.ts'] }]), [['a'], ['b']]);
});

test('a repository root path runs alone', () => {
  assert.deepEqual(waveIds([{ id: 'root', paths: ['./'] }, { id: 'file', paths: ['src/a.ts'] }]), [['root'], ['file']]);
});

test('a directory without a trailing slash conflicts with a file inside it', () => {
  assert.deepEqual(waveIds([{ id: 'dir', paths: ['src/core'] }, { id: 'file', paths: ['src/core/landing.ts'] }]), [['dir'], ['file']]);
  assert.deepEqual(waveIds([{ id: 'file', paths: ['src/core/landing.ts'] }, { id: 'dir', paths: ['src/core'] }]), [['file'], ['dir']]);
});

test('a directory does not conflict with a sibling sharing its name prefix', () => {
  assert.deepEqual(waveIds([{ id: 'core', paths: ['src/core'] }, { id: 'extra', paths: ['src/core-extra/a.ts'] }]), [['core', 'extra']]);
});

test('a dependent task runs in a later wave despite disjoint paths', () => {
  assert.deepEqual(waveIds([{ id: 'a', paths: ['src/a.ts'], dependsOn: ['b'] }, { id: 'b', paths: ['src/b.ts'] }]), [['b'], ['a']]);
});

test('a dependent task follows its latest dependency while unrelated tasks fill earlier waves', () => {
  assert.deepEqual(
    waveIds([
      { id: 'a', paths: ['src/a.ts'] },
      { id: 'b', paths: ['src/b.ts'], dependsOn: ['a'] },
      { id: 'c', paths: ['src/c.ts'], dependsOn: ['a', 'b'] },
      { id: 'd', paths: ['src/d.ts'] },
    ]),
    [['a', 'd'], ['b'], ['c']],
  );
});

test('an unscoped dependency and an unscoped dependent each run alone in order', () => {
  assert.deepEqual(
    waveIds([{ id: 'last', dependsOn: ['middle'] }, { id: 'middle', paths: ['src/a.ts'], dependsOn: ['first'] }, { id: 'first' }]),
    [['first'], ['middle'], ['last']],
  );
});

test('blank and duplicate ids throw', () => {
  assert.throws(() => partitionTaskWaves([{ id: '  ' }]), /blank/);
  assert.throws(() => partitionTaskWaves([{ id: 'a' }, { id: 'a' }]), /Duplicate task id: a/);
});

test('unknown, self, and cyclic dependencies throw', () => {
  assert.throws(() => partitionTaskWaves([{ id: 'a', dependsOn: ['missing'] }]), /unknown task: missing/);
  assert.throws(() => partitionTaskWaves([{ id: 'a', dependsOn: ['a'] }]), /depends on itself/);
  assert.throws(() => partitionTaskWaves([{ id: 'a', dependsOn: ['b'] }, { id: 'b', dependsOn: ['a'] }]), /cycle/);
});
