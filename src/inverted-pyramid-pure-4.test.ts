import assert from 'node:assert/strict';

import { readFileSync, writeFileSync } from 'node:fs';

import { join } from 'node:path';

import { test } from 'node:test';

import { fixture, recordArgs } from './inverted-pyramid.test.fixture.js';

import { tryExecFixtureGitSync } from './core/git-paths.test.fixture.js';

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

test('verdict rejects invalid records, requires a patch-bound countersign, and carries across a rebase', async (t) => {
  const { git, cli, json, commit } = fixture(t, { execGit: tryExecFixtureGitSync });
  const base = commit('unit.test.js', "test('regression', () => {});\n", 'Add regression coverage');
  git('switch', '-qc', 'topic');
  git('rm', '-q', 'unit.test.js');
  git('commit', '-qm', 'Remove obsolete test');
  const originalHead = git('rev-parse', 'HEAD');
  const options = ['--base', base, '--head', 'topic'];
  const args = [...recordArgs('42'), ...options];
  const rejected = async (reason: RegExp, ...flags: string[]) => {
    const result = await cli(...args, ...flags);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, reason);
  };
  await rejected(/independent verifier/i, '--verifier', 'builder');
  const empty = await cli('verdict', 'record', '--pr', '42', '--owner', 'builder', '--verifier', 'reviewer',
    '--decision', 'pass', '--summary', 'No proof', '--evidence', '   ', ...options);
  assert.equal(empty.status, 1, empty.stdout);
  assert.match(empty.stderr, /live evidence/i);
  await rejected(/countersign/i);
  assert.deepEqual(await json(['verdict', 'list']), []);
  assert.partialDeepStrictEqual(await json(['verdict', 'check', '--pr', '42', ...options], 1), { valid: false });
  const signerArgs = ['verdict', 'countersign', '--current', '--pr', '42', '--owner', 'builder', ...options,
    '--reason', 'Obsolete behavior', '--proof', 'review/42'];
  const selfSign = await cli(...signerArgs, '--by', 'builder');
  assert.equal(selfSign.status, 1, selfSign.stdout);
  assert.match(selfSign.stderr, /other than the author/i);
  await json([...signerArgs, '--by', 'root']);
  assert.deepEqual(await json(['verdict', 'list']), []);
  assert.partialDeepStrictEqual(await json(['verdict', 'check', '--pr', '42', ...options], 1), { valid: false });
  assert.partialDeepStrictEqual(await json([...args, '--evidence', 'manual reproduction', '--gate-summary', 'Checks passed',
    '--model', 'review-model', '--cost', '0.25', '--attempts', '1', '--duration-ms', '450']), {
    decision: 'pass', headSha: originalHead, gateSummary: 'Checks passed', liveEvidence: ['test run', 'manual reproduction'],
    metrics: { model: 'review-model', attempts: 1, durationMs: 450, estimatedCostUsd: 0.25 },
  });

  git('switch', '-q', 'main');
  const trunk = commit('unrelated.txt', 'New trunk commit\n', 'Move trunk');
  git('branch', '-f', 'topic', 'main');
  git('switch', '-q', 'topic');
  git('rm', '-q', 'unit.test.js');
  git('commit', '-qm', 'Remove obsolete test');
  assert.notEqual(git('rev-parse', 'HEAD'), originalHead);
  assert.partialDeepStrictEqual(await json(['verdict', 'check', '--pr', '42']), { valid: true, carriedByPatchId: true });
  assert.partialDeepStrictEqual(await json(['verdict', 'list']), [{ headSha: originalHead, baseSha: base }]);
  commit('additional.txt', 'Changed patch\n', 'Change verified patch');
  assert.partialDeepStrictEqual(await json(['verdict', 'check', '--pr', '42', '--base', trunk], 1), { valid: false });
  assert.equal(git('status', '--porcelain'), '');

  const rejectedArgs = [...recordArgs('44'), ...options];
  assert.partialDeepStrictEqual(await json([...rejectedArgs, '--decision', 'fail']), { decision: 'fail' });
  await json(['verdict', 'countersign', '--current', '--pr', '44', '--owner', 'builder', ...options,
    '--by', 'root', '--reason', 'Obsolete behavior', '--proof', 'review/44']);
  const repeated = await cli(...rejectedArgs);
  assert.equal(repeated.status, 1, repeated.stdout);
  assert.match(repeated.stderr, /already rejected/i);
});
