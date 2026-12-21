import assert from 'node:assert/strict';

import { writeFileSync } from 'node:fs';

import { join } from 'node:path';

import { test } from 'node:test';

import { fixture, recordArgs } from './inverted-pyramid.test.fixture.js';

test('fleet audits live side effects, suppresses quiet ticks, and reports yield, cost, and reverts', async (t) => {
  const { root, git, cli, json, commit } = fixture(t);
  const add = (id: string, ...flags: string[]) => json([
    'fleet', 'add', '--id', id, '--title', id, '--branch', id, '--owner', 'builder', ...flags,
  ]);
  const update = (id: string, ...flags: string[]) => json(['fleet', 'update', '--id', id, ...flags]);
  await add('stalled', '--stage', 'build', '--stuck-after-ms', '1');
  await add('waiting', '--stage', 'verify', '--stuck-after-ms', '1');
  await add('moving', '--stage', 'repro', '--model', 'builder-model');
  await add('shipped', '--model', 'builder-model');
  await add('reverted', '--model', 'builder-model');
  await update('moving', '--stage', 'build', '--repro', 'Verified the bug', '--rebased', '1');
  await update('shipped', '--stage', 'verify', '--pr', '7');
  await update('shipped', '--stage', 'merged', '--attempts', '1', '--cost', '1.5', '--duration-ms', '300');
  await update('reverted', '--stage', 'land', '--pr', '8');
  await update('reverted', '--stage', 'merged', '--attempts', '2', '--cost', '2', '--duration-ms', '600', '--reverted');
  const head = commit('change.txt', 'Test fixture\n', 'Add verified change');
  await json([...recordArgs('7'), '--base', 'HEAD^', '--model', 'review-model', '--cost', '0.5']);

  const now = '2099-01-01T00:00:00.000Z';
  const later = '2099-01-01T00:00:01.000Z';
  const path = join(root, 'observations.json');
  const observe = (trailAt: string) => writeFileSync(path, JSON.stringify({
    waiting: { waitingOnHuman: true }, moving: { pushedSha: head, trailAt, ciState: 'pending' },
  }));
  observe(now);
  const options = ['--observations', '../observations.json'];
  assert.partialDeepStrictEqual(await json(['fleet', 'audit', ...options, '--now', now]), {
    changedSinceLastTick: true, replaceIds: [], waitingIds: ['waiting'],
  });
  const audit = ['fleet', 'audit', ...options, '--now', later];
  assert.partialDeepStrictEqual(await json(audit), { changedSinceLastTick: true, replaceIds: ['stalled'], waitingIds: ['waiting'] });
  observe('2098-12-31T23:59:00.000Z');
  assert.partialDeepStrictEqual(await json(audit), { changedSinceLastTick: false, replaceIds: ['stalled'], waitingIds: ['waiting'] });
  const quiet = await cli(...audit);
  assert.equal(quiet.status, 0, quiet.stderr);
  assert.match(quiet.stdout, /no liveness changes/i);
  const items = await json(['fleet', 'list']);
  assert.ok(Array.isArray(items));
  assert.partialDeepStrictEqual(items.find((item: unknown) => typeof item === 'object' && item !== null
    && 'id' in item && item.id === 'moving'), {
    stage: 'build', lastPushedSha: head, lastTrailAt: now, reproEvidence: 'Verified the bug', rebasedCount: 1,
  });
  assert.partialDeepStrictEqual(await json(['fleet', 'metrics']), {
    totalItems: 5, mergedCount: 2, revertedCount: 1, revertRate: 0.5, firstPassYield: 0.2,
    totalEstimatedCostUsd: 4, avgCostPerMergedUsd: 2, avgDurationMs: 450,
    byModel: { 'builder-model': { runs: 3, passes: 2, firstPassCount: 1, totalCostUsd: 3.5 },
      'review-model': { runs: 1, passes: 1, firstPassRate: 1, totalCostUsd: 0.5 } },
  });
  const summary = await cli('fleet', 'summary', ...options);
  assert.equal(summary.status, 0, summary.stderr);
  assert.match(summary.stdout, /^# Fleet brief/);
  assert.match(summary.stdout, /Revert rate 50\.0%/);
  assert.match(summary.stdout, /First-pass yield 20\.0%/);
  assert.match(summary.stdout, /## Waiting for an operator decision[\s\S]*waiting/);
  assert.partialDeepStrictEqual(await json(['fleet', 'summary', ...options]), {
    audit: { waitingIds: ['waiting'] }, metrics: { mergedCount: 2 },
  });
  const removedAlias = await cli('fleet', 'ketchup', ...options);
  assert.equal(removedAlias.status, 1);
  assert.match(removedAlias.stderr, /Parallel-tasks action/);
  assert.equal(git('status', '--porcelain'), '');
});

test('fleet audit gives new items a first observation window and preserves fresh pushes across ticks', async (t) => {
  const { root, git, json } = fixture(t);
  await json(['fleet', 'add', '--id', 'fresh', '--title', 'New task', '--branch', 'fresh', '--owner', 'builder',
    '--stuck-after-ms', '1000']);
  await json(['fleet', 'add', '--id', 'moving', '--title', 'Active task', '--branch', 'moving', '--owner', 'builder',
    '--stuck-after-ms', '1000']);
  const head = git('rev-parse', 'HEAD');
  const observation = join(root, 'observations.json');
  writeFileSync(observation, JSON.stringify({ moving: { pushedSha: head } }));
  const now = Date.now() + 10_000;
  const audit = (at: number) => json(['fleet', 'audit', '--observations', observation, '--now', new Date(at).toISOString()]);
  assert.partialDeepStrictEqual(await audit(now), {
    replaceIds: [], items: [{ id: 'fresh', health: 'healthy' }, { id: 'moving', health: 'healthy' }],
  });
  assert.partialDeepStrictEqual(await audit(now + 1), {
    replaceIds: [], items: [{ id: 'fresh', health: 'healthy' }, { id: 'moving', health: 'healthy' }],
  });
  assert.partialDeepStrictEqual(await audit(now + 1001), {
    replaceIds: ['fresh', 'moving'], items: [{ id: 'fresh', health: 'stuck' }, { id: 'moving', health: 'stuck' }],
  });
  const directUpdated = await json(['fleet', 'update', '--id', 'fresh', '--pushed-sha', head]);
  assert.ok(typeof directUpdated === 'object' && directUpdated !== null && 'lastPushedAt' in directUpdated
    && typeof directUpdated.lastPushedAt === 'string');
  const pushedAtMs = Date.parse(directUpdated.lastPushedAt);
  writeFileSync(observation, JSON.stringify({}));
  assert.partialDeepStrictEqual(await audit(pushedAtMs + 500), {
    items: [{ id: 'fresh', health: 'healthy' }, { id: 'moving', health: 'healthy' }],
  });
  assert.partialDeepStrictEqual(await audit(now + 2000), {
    items: [{ id: 'fresh', health: 'stuck' }, { id: 'moving', health: 'stuck' }],
  });
});
