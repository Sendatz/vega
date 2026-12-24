import assert from 'node:assert/strict';
import test from 'node:test';
import { createWork } from '../core/work.js';
import { parseRemoteBatch } from './work-remote-batch.js';

const HEAD = 'a'.repeat(40);
const item = createWork({
  title: 'neutral',
  kind: 'change',
  ownerId: 'owner',
  binding: { ownership: 'vega', worktreeRoot: '/tmp/work', branch: 'feature/neutral', baseRef: 'main', baseSha: 'c'.repeat(40) },
}, 'feature/neutral', '2026-01-01T00:00:00.000Z');

function ciState(state: string, ...conclusions: readonly string[]): string | undefined {
  const nodes = conclusions.map((conclusion) => ({ __typename: 'CheckRun', status: 'COMPLETED', conclusion }));
  const pr = {
    number: 17, state: 'OPEN', headRefOid: HEAD, headRefName: 'feature/neutral', mergedAt: null, mergeCommit: null,
    isCrossRepository: false, baseRepository: { nameWithOwner: 'owner/repo' },
    commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: { state, contexts: { nodes, pageInfo: { hasNextPage: false } } } } }] },
  };
  const value = { data: { repository: { nameWithOwner: 'owner/repo', q0: { nodes: [pr], pageInfo: { hasNextPage: false } } } } };
  const observation = parseRemoteBatch(value, 'owner/repo', [item])[0];
  return observation?.available === true ? observation.pr?.ci : undefined;
}

test('NEUTRAL and SKIPPED CheckRuns do not fail a successful rollup', () => {
  assert.equal(ciState('SUCCESS', 'SUCCESS', 'SKIPPED', 'NEUTRAL'), 'passing');
  assert.equal(ciState('SUCCESS', 'SKIPPED'), 'passing');
  assert.equal(ciState('SUCCESS', 'NEUTRAL'), 'passing');
});

test('NEUTRAL and SKIPPED CheckRuns do not override a pending or failed rollup', () => {
  assert.equal(ciState('PENDING', 'SKIPPED', 'NEUTRAL'), 'pending');
  assert.equal(ciState('EXPECTED', 'SKIPPED'), 'pending');
  assert.equal(ciState('FAILURE', 'SKIPPED', 'NEUTRAL'), 'failing');
  assert.equal(ciState('ERROR', 'NEUTRAL'), 'failing');
});

test('failing conclusions still fail beside NEUTRAL and SKIPPED CheckRuns', () => {
  for (const conclusion of ['ACTION_REQUIRED', 'CANCELLED', 'FAILURE', 'STALE', 'STARTUP_FAILURE', 'TIMED_OUT']) {
    assert.equal(ciState('SUCCESS', 'NEUTRAL', conclusion, 'SKIPPED'), 'failing', conclusion);
  }
});
