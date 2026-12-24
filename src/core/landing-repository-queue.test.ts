import assert from 'node:assert/strict';
import test from 'node:test';
import { executeReviewedLanding, type LandingExecutor } from './landing.js';
import { isLandingPrView, isLandingRepoView } from './landing-view.test.fixture.js';
import { repositoryQueueFixture, requiredCiFixture } from './required-ci.test.fixture.js';

const HEAD = 'a'.repeat(40);
const TRUNK = 'b'.repeat(40);
const OTHER = 'c'.repeat(40);

interface Remote {
  readonly queue?: unknown;
  readonly conclusion?: string;
  readonly supplied?: string;
}

function queueAnswer(change: Readonly<Record<string, unknown>> = {}) {
  return { data: { repository: {
    nameWithOwner: 'owner/repo', ref: { name: 'main', target: { oid: TRUNK } }, mergeQueue: null, ...change,
  } } };
}

async function land(mergeQueue: boolean, during: Remote, { confirmed = true, host }: { confirmed?: boolean; host?: string } = {}) {
  let remote: Remote = {};
  const events: string[] = [];
  const writes: string[][] = [];
  const pinned = { repo: 'owner/repo', branch: 'main', trunk: TRUNK };
  const answer = (args: readonly string[]): readonly [string, unknown] => {
    if (isLandingRepoView(args)) {
      return ['repo', {
        defaultBranchRef: { name: 'main', target: { oid: TRUNK } }, nameWithOwner: 'owner/repo',
        ...(host === undefined ? {} : { url: `https://${host}/owner/repo` }),
      }];
    }
    if (isLandingPrView(args, 42, ['rollup', 'after', 'auto'])) {
      const merged = writes.length > 0 && !mergeQueue;
      return ['pr', {
        state: merged ? 'MERGED' : 'OPEN', mergedAt: merged ? '2026-01-01T00:00:00Z' : null, baseRefName: 'main',
        headRefOid: HEAD, baseRefOid: TRUNK, mergeCommit: merged ? { oid: OTHER } : null,
        autoMergeRequest: writes.length > 0 ? { enabledAt: '2026-01-01T00:00:00Z' } : null,
        statusCheckRollup: [{ __typename: 'CheckRun', name: 'supplied', status: 'COMPLETED', conclusion: remote.supplied ?? 'SUCCESS' }],
      }];
    }
    if (args.some((arg) => arg.includes('mergeQueueEntry'))) return ['entry', {}];
    const absence = repositoryQueueFixture(args, { ...pinned, ...(host === undefined ? {} : { host }) });
    if (absence !== undefined) return ['queue', 'queue' in remote ? remote.queue : absence];
    const policy = requiredCiFixture(args, { ...pinned, head: HEAD, conclusion: remote.conclusion ?? 'SUCCESS' });
    assert.notEqual(policy, undefined, `unexpected gh ${args.join(' ')}`);
    if (args[1]?.includes('/rules/')) return ['rules', policy];
    return [args[1] === 'graphql' ? 'ci' : 'branch', policy];
  };
  const executor: LandingExecutor = async (command, args) => {
    assert.equal(command, 'gh');
    if (args[0] === 'pr' && args[1] === 'merge') {
      events.push('merge');
      writes.push([...args]);
      return { stdout: '' };
    }
    const [kind, value] = answer(args);
    events.push(kind);
    if (value instanceof Error) throw value;
    return { stdout: JSON.stringify(value) };
  };
  const result = await executeReviewedLanding({
    repoRoot: '/synthetic', prNumber: 42, mode: 'full', mergeQueue, executor, requiredChecks: { kind: 'names', names: ['supplied'] },
    impact: {
      action: 'merge', reasons: [], overlappingFiles: [], lockfileChangedOnBoth: false, callerFilesChanged: [],
      carriedByPatchId: false, evaluatedRefs: { head: HEAD, trunk: TRUNK },
    },
  }, async () => {
    events.push('confirm');
    remote = during;
    return confirmed;
  }, async () => {
    events.push('local');
    return true;
  });
  return { result, writes, events, afterConfirm: events.slice(events.indexOf('confirm') + 1) };
}

const REREAD = ['branch', 'rules', 'ci', 'repo', 'queue', 'pr'];
const PRESENT = queueAnswer({ mergeQueue: { id: 'MQ_1' } });
const REQUIRED = /^Reviewed landing cannot merge directly because main requires a merge queue\.$/;
const UNCONFIRMED = /^Reviewed landing cannot merge directly because GitHub did not confirm that main has no merge queue\.$/;

for (const host of [undefined, 'github.example.test:8443']) {
  test(`direct reviewed landing merges once after ${host ?? 'the default host'} confirms no repository queue`, async () => {
    const { result, writes, events, afterConfirm } = await land(false, {}, host === undefined ? {} : { host });
    assert.equal(result.status, 'merged', result.reason);
    assert.deepEqual(writes, [['pr', 'merge', '42', '--squash', '--match-head-commit', HEAD]]);
    assert.deepEqual(afterConfirm, [...REREAD, 'local', 'merge', 'pr']);
    assert.equal(events.filter((event) => event === 'queue').length, 1);
  });
}

const refused: readonly (readonly [string, unknown, RegExp])[] = [
  ['a queue is present', PRESENT, REQUIRED],
  ['the queue field is missing', queueAnswer({ mergeQueue: undefined }), UNCONFIRMED],
  ['the queue has no id', queueAnswer({ mergeQueue: {} }), UNCONFIRMED],
  ['the answer names another repository', queueAnswer({ nameWithOwner: 'owner/other' }), UNCONFIRMED],
  ['the answer names another branch', queueAnswer({ ref: { name: 'next', target: { oid: TRUNK } } }), UNCONFIRMED],
  ['the answer has another trunk commit', queueAnswer({ ref: { name: 'main', target: { oid: OTHER } } }), UNCONFIRMED],
  ['the answer carries errors', { ...queueAnswer(), errors: [{ message: 'secret read detail' }] }, UNCONFIRMED],
  ['the answer is not an object', null, UNCONFIRMED],
  ['the read fails', new Error('secret read detail'), UNCONFIRMED],
];
for (const [name, queue, reason] of refused) {
  test(`direct reviewed landing sends no merge when ${name} after confirmation`, async () => {
    const { result, writes, afterConfirm } = await land(false, { queue });
    assert.equal(result.status, 'blocked');
    assert.match(result.reason, reason);
    assert.equal(writes.length, 0);
    assert.deepEqual(afterConfirm, REREAD);
  });
}

test('direct reviewed landing reports failed CI before a repository queue', async () => {
  for (const [during, reads] of [
    [{ queue: PRESENT, conclusion: 'FAILURE' }, ['branch', 'rules', 'ci']],
    [{ queue: PRESENT, supplied: 'FAILURE' }, REREAD],
  ] as const) {
    const { result, writes, afterConfirm } = await land(false, during);
    assert.equal(result.status, 'blocked');
    assert.match(result.reason, /^Required CI .* is failed\./);
    assert.equal(writes.length, 0);
    assert.deepEqual(afterConfirm, reads);
  }
});

test('queued reviewed landing never asks the repository for a queue', async () => {
  const { result, writes, events } = await land(true, { queue: PRESENT });
  assert.equal(result.status, 'pending-auto-merge', result.reason);
  assert.equal(writes.length, 1);
  assert.equal(events.includes('queue'), false);
});

test('direct reviewed landing never asks the repository for a queue when confirmation is refused', async () => {
  const { result, writes, events } = await land(false, { queue: PRESENT }, { confirmed: false });
  assert.equal(result.status, 'blocked');
  assert.equal(writes.length, 0);
  assert.equal(events.at(-1), 'confirm');
  assert.equal(events.includes('queue'), false);
});
