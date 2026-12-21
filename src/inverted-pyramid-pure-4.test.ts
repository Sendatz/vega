import assert from 'node:assert/strict';

import { readFileSync, writeFileSync } from 'node:fs';

import { join } from 'node:path';

import { test } from 'node:test';

import { fixture } from './inverted-pyramid.test.fixture.js';

test('fleet rejects adding merged items directly, replaces owners, and requires verification before merge', async (t) => {
  const { cli, json } = fixture(t);
  const directMerged = await cli('fleet', 'add', '--id', 'bad', '--title', 'Bad', '--branch', 'bad', '--owner', 'builder', '--stage', 'merged');
  assert.equal(directMerged.status, 1, directMerged.stdout);
  assert.match(directMerged.stderr, /merged stage/i);
  await json(['fleet', 'add', '--id', 'task', '--title', 'Task', '--branch', 'topic', '--owner', 'original',
    '--model', 'original-model', '--stage', 'repro']);
  const update = ['fleet', 'update', '--id', 'task'];
  assert.partialDeepStrictEqual(await json([...update, '--owner', 'replacement', '--model', 'replacement-model']), {
    ownerId: 'replacement', ownerModel: 'replacement-model', stage: 'repro',
  });
  assert.partialDeepStrictEqual(await json([...update, '--stage', 'build', '--non-bug']), { stage: 'build' });
  const merge = await cli(...update, '--stage', 'merged', '--pr', '12');
  assert.equal(merge.status, 1, merge.stdout);
  assert.match(merge.stderr, /cannot merge from build/);
  assert.partialDeepStrictEqual(await json(['fleet', 'list']), [{ ownerId: 'replacement', ownerModel: 'replacement-model', stage: 'build' }]);
});

test('evolve apply rejects an unknown rule ID without changing the pack', async (t) => {
  const { root, cli } = fixture(t);
  const pack = join(root, 'svega-pack.json');
  const manifest = JSON.stringify({ version: 1, id: 'evolved-policy', name: 'Evolved policy', scope: 'team' });
  writeFileSync(pack, manifest);
  const result = await cli('evolve', 'apply', '--pack', pack, '--ids', 'unknown-id');
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /unknown evolved rule IDs: unknown-id/i);
  assert.equal(readFileSync(pack, 'utf8'), manifest);
});
