import assert from 'node:assert/strict';
import test from 'node:test';
import { createWork } from '../core/work.js';
import type { WorkItem } from '../types.js';
import { parseRemoteBatch } from './work-remote-batch.js';

const REPOSITORY = 'Sendatz/vega';
const HEAD = 'a'.repeat(40);
const MERGE = 'b'.repeat(40);
const NOW = '2026-01-01T00:00:00.000Z';

function item(branch: string, pr?: number): WorkItem {
  const created = createWork({
    title: branch,
    kind: 'change',
    ownerId: 'owner',
    binding: { ownership: 'vega', worktreeRoot: '/tmp/work', branch, baseRef: 'main', baseSha: 'c'.repeat(40) },
  }, branch, NOW);
  return pr === undefined ? created : { ...created, pr };
}

function candidate(branch: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 17,
    state: 'OPEN',
    headRefOid: HEAD,
    headRefName: branch,
    mergedAt: null,
    mergeCommit: null,
    isCrossRepository: false,
    baseRepository: { nameWithOwner: REPOSITORY },
    commits: {
      nodes: [{ commit: { oid: HEAD, statusCheckRollup: {
        state: 'SUCCESS',
        contexts: { nodes: [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }], pageInfo: { hasNextPage: false } },
      } } }],
    },
    ...overrides,
  };
}

function response(groups: readonly unknown[], repository = REPOSITORY, errors?: readonly unknown[]): unknown {
  return {
    ...(errors === undefined ? {} : { errors }),
    data: {
      repository: {
        nameWithOwner: repository,
        ...Object.fromEntries(groups.map((group, index) => [`q${index}`, group])),
      },
    },
  };
}

function group(nodes: readonly unknown[], hasNextPage = false): unknown {
  return { nodes, pageInfo: { hasNextPage } };
}

test('keeps alias order and returns only fully matched same-repository observations', () => {
  const items = [item('feature/one', 17), item('feature/two')];
  const result = parseRemoteBatch(response([
    group([candidate('feature/one')]),
    group([candidate('feature/two', { number: 18 })]),
  ]), REPOSITORY, items);

  assert.deepEqual(result, [
    { available: true, pr: { number: 17, state: 'open', headSha: HEAD, ci: 'passing' } },
    { available: true, pr: { number: 18, state: 'open', headSha: HEAD, ci: 'passing' } },
  ]);
});

test('returns available without a PR only for an empty unbound discovery', () => {
  assert.deepEqual(parseRemoteBatch(response([group([])]), REPOSITORY, [item('feature/none')]), [{ available: true }]);
  assert.equal(parseRemoteBatch(response([group([])]), REPOSITORY, [item('feature/known', 17)])[0]?.available, false);
  const openWithProspectiveMerge = candidate('feature/open', { mergeCommit: { oid: MERGE } });
  assert.deepEqual(parseRemoteBatch(response([group([openWithProspectiveMerge])]), REPOSITORY, [item('feature/open')]), [
    { available: true, pr: { number: 17, state: 'open', headSha: HEAD, ci: 'passing' } },
  ]);
});

test('holds on alias mixups, incomplete pages, duplicate candidates, and repository mismatches', () => {
  const items = [item('feature/one'), item('feature/two')];
  const first = items[0];
  const second = items[1];
  assert.ok(first);
  assert.ok(second);
  const swapped = response([group([candidate('feature/two')]), group([candidate('feature/one')])]);
  assert.ok(parseRemoteBatch(swapped, REPOSITORY, items).every((observation) => !observation.available));
  assert.equal(parseRemoteBatch(response([group([candidate('feature/one')], true)]), REPOSITORY, [first])[0]?.available, false);
  assert.equal(parseRemoteBatch(response([group([candidate('feature/one'), candidate('feature/one', { number: 18 })])]), REPOSITORY, [first])[0]?.available, false);
  assert.equal(parseRemoteBatch(response([group([candidate('feature/one')])], 'Elsewhere/project'), REPOSITORY, [first])[0]?.available, false);
});

test('holds on forks, wrong branches, stale merged heads, and GraphQL errors', () => {
  const branch = 'feature/one';
  const merged = candidate(branch, {
    state: 'MERGED',
    mergedAt: NOW,
    mergeCommit: { oid: MERGE },
  });
  const fork = candidate(branch, { isCrossRepository: true });
  const wrongBranch = candidate(branch, { headRefName: 'feature/other' });
  assert.equal(parseRemoteBatch(response([group([fork])]), REPOSITORY, [item(branch)])[0]?.available, false);
  assert.equal(parseRemoteBatch(response([group([wrongBranch])]), REPOSITORY, [item(branch)])[0]?.available, false);
  assert.equal(parseRemoteBatch(response([group([merged])]), REPOSITORY, [item(branch, 17)])[0]?.available, false);
  assert.equal(parseRemoteBatch(response([group([])], REPOSITORY, [{ message: 'partial' }]), REPOSITORY, [item(branch)])[0]?.available, false);
});

test('rejects malformed SHA, incomplete CI contexts, unknown states, and truncated CI pages', () => {
  const branch = 'feature/one';
  const invalid = [
    candidate(branch, { headRefOid: 'bad' }),
    candidate(branch, { state: 'UNKNOWN' }),
    candidate(branch, { commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: {
      state: 'SUCCESS', contexts: { nodes: [], pageInfo: { hasNextPage: true } },
    } } }] } }),
  ];
  for (const pr of invalid) {
    assert.equal(parseRemoteBatch(response([group([pr])]), REPOSITORY, [item(branch)])[0]?.available, false);
  }
  const cancelled = candidate(branch, { commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: {
    state: 'SUCCESS', contexts: { nodes: [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'CANCELLED' }], pageInfo: { hasNextPage: false } },
  } } }] } });
  assert.deepEqual(parseRemoteBatch(response([group([cancelled])]), REPOSITORY, [item(branch)]), [
    { available: true, pr: { number: 17, state: 'open', headSha: HEAD, ci: 'failing' } },
  ]);
});
