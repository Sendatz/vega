import assert from 'node:assert/strict';

import { test } from 'node:test';

import { fixture, recordArgs } from './inverted-pyramid.test.fixture.js';

test('verdict record links only the explicitly selected fleet item', async (t) => {
  const { git, commit, cli, json } = fixture(t);
  git('switch', '-qc', 'topic');
  commit('topic.txt', 'Topic change\n', 'Topic change');
  for (const id of ['selected', 'unrelated']) {
    await json(['fleet', 'add', '--id', id, '--title', id, '--branch', 'topic', '--owner', 'builder', '--stage', 'build']);
  }
  await json(recordArgs('77'));
  const before = await json(['fleet', 'list']);
  assert.partialDeepStrictEqual(before, [{ id: 'selected', stage: 'build' }, { id: 'unrelated', stage: 'build' }]);
  await json([...recordArgs('#77'), '--fleet-id', 'selected']);
  const after = await json(['fleet', 'list']);
  assert.partialDeepStrictEqual(after, [{ id: 'selected', stage: 'verify', prNumber: 77 }, { id: 'unrelated', stage: 'build' }]);
  assert.ok(Array.isArray(before) && Array.isArray(after));
  assert.deepEqual(after[1], before[1]);
  const conflict = await cli(...recordArgs('78'), '--fleet-id', 'selected');
  assert.equal(conflict.status, 1, conflict.stdout);
  assert.match(conflict.stderr, /already tracks PR #77/);
  assert.partialDeepStrictEqual(await json(['verdict', 'list']), [{ prRef: '77' }]);
});

test('stack landing checks the child delta against changes on trunk', async (t) => {
  const { git, json, commit } = fixture(t);
  git('switch', '-qc', 'parent');
  const parent = commit('shared.txt', 'Parent change\n', 'Stack parent');
  git('switch', '-qc', 'child');
  commit('shared.txt', 'Child change\n', 'Stack child');
  git('switch', '-q', 'main');
  commit('unrelated.txt', 'Trunk change\n', 'Advance trunk');
  git('switch', '-q', 'child');
  await json([...recordArgs('12'), '--base', parent]);
  assert.partialDeepStrictEqual(await json(['land', 'check', '--mode', 'stack', '--pr', '12', '--base', parent]), {
    action: 'merge', overlappingFiles: [],
  });
});
