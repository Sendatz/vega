import assert from 'node:assert/strict';
import test from 'node:test';
import type { FeatureDriverArtifact } from './feature-driver-types.js';
import { artifactFailures } from './retained-artifacts.js';

type Snapshot = Parameters<typeof artifactFailures>[0];

function file(path: string, sha256 = 'a'): FeatureDriverArtifact {
  return Object.freeze({ path, sha256 });
}

function snapshot(artifacts: readonly FeatureDriverArtifact[], absent: readonly string[] = []): Snapshot {
  return Object.freeze({ artifacts: Object.freeze([...artifacts]), absent: Object.freeze([...absent]) });
}

const absentNow = (glob: string): string => `Required artifact is absent: ${glob}`;
const absentAfterExercise = (glob: string): string => `Required artifact was absent after the exercise: ${glob}`;
const removed = (path: string): string => `Required artifact was removed after the exercise: ${path}`;
const changed = (path: string): string => `Required artifact changed after the exercise: ${path}`;

test('unchanged artifacts pass, including reordered records and files that only teardown added', () => {
  assert.deepEqual(artifactFailures(snapshot([]), snapshot([])), []);
  assert.deepEqual(artifactFailures(
    snapshot([file('a.json', '1'), file('b.json', '2')]),
    snapshot([file('c.json', '3'), file('b.json', '2'), file('a.json', '1')]),
  ), []);
});

test('a deleted artifact is reported as absent and then removed', () => {
  assert.deepEqual(
    artifactFailures(snapshot([file('env.json')]), snapshot([], ['env.json'])),
    [absentNow('env.json'), removed('env.json')],
  );
});

test('a file deleted from a glob that still matches is reported as removed only', () => {
  assert.deepEqual(
    artifactFailures(snapshot([file('logs/a.log'), file('logs/b.log')]), snapshot([file('logs/b.log')])),
    [removed('logs/a.log')],
  );
});

test('changed bytes are reported', () => {
  assert.deepEqual(
    artifactFailures(snapshot([file('env.json', '1')]), snapshot([file('env.json', '2')])),
    [changed('env.json')],
  );
});

test('the same bytes at a new path do not replace the exercised file', () => {
  assert.deepEqual(
    artifactFailures(snapshot([file('logs/a.log')]), snapshot([file('logs/b.log')])),
    [removed('logs/a.log')],
  );
});

test('paths are compared exactly without lexical normalization', () => {
  for (const [before, after] of [['env.json', './env.json'], ['a/../env.json', 'env.json'], ['Env.json', 'env.json'], ['a//b', 'a/b']] as const) {
    assert.deepEqual(artifactFailures(snapshot([file(before)]), snapshot([file(after)])), [removed(before)], before);
  }
});

test('a glob missing at both points is reported once', () => {
  assert.deepEqual(artifactFailures(snapshot([], ['env.json']), snapshot([], ['env.json'])), [absentNow('env.json')]);
});

test('a glob missing after the exercise fails even when teardown creates it', () => {
  assert.deepEqual(
    artifactFailures(snapshot([], ['env.json']), snapshot([file('env.json')])),
    [absentAfterExercise('env.json')],
  );
});

test('overlapping globs that teardown satisfies with one file are each reported', () => {
  assert.deepEqual(
    artifactFailures(snapshot([], ['logs/*.log', 'logs/a.log']), snapshot([file('logs/a.log')])),
    [absentAfterExercise('logs/*.log'), absentAfterExercise('logs/a.log')],
  );
});

test('failures are ordered as final absences, late creations, then exercised files in exercise order', () => {
  const exercised = snapshot([file('z.log'), file('kept'), file('b.log', '1'), file('a.log')], ['late-2', 'never', 'late-1']);
  const final = snapshot([file('late-1'), file('b.log', '2'), file('kept'), file('late-2')], ['never', 'a.log']);
  const exercisedCopy = structuredClone(exercised);
  const finalCopy = structuredClone(final);

  assert.deepEqual(artifactFailures(exercised, final), [
    absentNow('never'),
    absentNow('a.log'),
    absentAfterExercise('late-2'),
    absentAfterExercise('late-1'),
    removed('z.log'),
    changed('b.log'),
    removed('a.log'),
  ]);
  assert.deepEqual(exercised, exercisedCopy);
  assert.deepEqual(final, finalCopy);
});
