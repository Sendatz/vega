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
