import assert from 'node:assert/strict';
import test from 'node:test';
import { createWork } from '../core/work.js';
import type { WorkItem } from '../types.js';
import { discoveredPrIndexes, parseRemoteBatch } from './work-remote-batch.js';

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

test('accepts at most 32 complete CI contexts', () => {
  const branch = 'feature/one';
  const contexts = (length: number) => Array.from({ length }, () => ({ __typename: 'StatusContext', state: 'SUCCESS' }));
  const observation = (length: number) => candidate(branch, { commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: {
    state: 'SUCCESS', contexts: { nodes: contexts(length), pageInfo: { hasNextPage: false } },
  } } }] } });

  assert.equal(parseRemoteBatch(response([group([observation(32)])]), REPOSITORY, [item(branch)])[0]?.available, true);
  assert.equal(parseRemoteBatch(response([group([observation(33)])]), REPOSITORY, [item(branch)])[0]?.available, false);
});

test('holds recognized noncompleted CheckRun statuses as pending and rejects unknown statuses', () => {
  const branch = 'feature/one';
  for (const status of ['WAITING', 'REQUESTED', 'PENDING', 'EXPECTED']) {
    const pending = candidate(branch, { commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: {
      state: 'PENDING', contexts: { nodes: [{ __typename: 'CheckRun', status, conclusion: null }], pageInfo: { hasNextPage: false } },
    } } }] } });
    assert.deepEqual(parseRemoteBatch(response([group([pending])]), REPOSITORY, [item(branch)]), [
      { available: true, pr: { number: 17, state: 'open', headSha: HEAD, ci: 'pending' } },
    ]);
  }
  const unknown = candidate(branch, { commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: {
    state: 'PENDING', contexts: { nodes: [{ __typename: 'CheckRun', status: 'MYSTERY', conclusion: null }], pageInfo: { hasNextPage: false } },
  } } }] } });
  assert.equal(parseRemoteBatch(response([group([unknown])]), REPOSITORY, [item(branch)])[0]?.available, false);
});

test('holds every row involved in duplicate discovered or reserved PR numbers', () => {
  const rows = [
    group([candidate('feature/known', { number: 17 })]),
    group([candidate('feature/discovered', { number: 17 })]),
    group([candidate('feature/isolated', { number: 19 })]),
  ];
  const result = parseRemoteBatch(response(rows), REPOSITORY, [
    item('feature/known', 17), item('feature/discovered'), item('feature/isolated'),
  ]);
  assert.equal(result[0]?.available, false);
  assert.equal(result[1]?.available, false);
  assert.deepEqual(result[2], { available: true, pr: { number: 19, state: 'open', headSha: HEAD, ci: 'passing' } });

  const reserved = parseRemoteBatch(response([
    group([candidate('feature/first', { number: 21 })]),
    group([candidate('feature/reserved', { number: 22 })]),
    group([candidate('feature/isolated', { number: 23 })]),
  ]), REPOSITORY, [item('feature/first'), item('feature/reserved', 21), item('feature/isolated')]);
  assert.equal(reserved[0]?.available, false);
  assert.equal(reserved[1]?.available, false);
  assert.deepEqual(reserved[2], { available: true, pr: { number: 23, state: 'open', headSha: HEAD, ci: 'passing' } });
});

test('discovers every queried PR number across partial and repeated nodes', () => {
  const items = [item('feature/one'), item('feature/two'), item('feature/three')];
  const partial = {
    errors: [{ message: 'partial' }],
    data: { repository: {
      q0: { nodes: [candidate('feature/one', { number: 41 })] },
      q1: { nodes: [candidate('feature/two', { number: 41 }), candidate('feature/two', { number: 42 })] },
      q2: { nodes: [candidate('feature/three', { number: 41 }), candidate('feature/three', { number: 42 })] },
    } },
  };

  assert.deepEqual(discoveredPrIndexes(partial, items), new Map([
    [41, new Set([0, 1, 2])],
    [42, new Set([1, 2])],
  ]));
  assert.ok(parseRemoteBatch(partial, REPOSITORY, items).every((observation) => !observation.available));

  const repeated = { data: { repository: { q0: { nodes: [candidate('feature/one', { number: 43 }), candidate('feature/one', { number: 43 })] } } } };
  assert.deepEqual(discoveredPrIndexes(repeated, [item('feature/one')]), new Map([[43, new Set([0])]]));
});

test('ignores out-of-range aliases, malformed topology, and unsafe PR numbers', () => {
  const items = [item('feature/one')];
  const value = { data: { repository: {
    q0: { nodes: [
      candidate('feature/one', { number: 0 }),
      candidate('feature/one', { number: -1 }),
      candidate('feature/one', { number: 1.5 }),
      candidate('feature/one', { number: Number.MAX_SAFE_INTEGER + 1 }),
      candidate('feature/one', { number: '44' }),
    ] },
    q1: { nodes: [candidate('feature/other', { number: 45 })] },
    q2: [candidate('feature/other', { number: 46 })],
    q3: { nodes: 'malformed' },
  } } };

  assert.deepEqual(discoveredPrIndexes(value, items), new Map());
  const unrelatedSuccess = response([group([candidate('feature/one', { number: 47 })])]);
  assert.deepEqual(discoveredPrIndexes(unrelatedSuccess, items), new Map([[47, new Set([0])]]));
  assert.equal(parseRemoteBatch(unrelatedSuccess, REPOSITORY, items)[0]?.available, true);
});

test('binds one exact known PR from a complete two-row same-branch page', () => {
  const branch = 'feature/known';
  const registered = item(branch, 52);
  const closedOlder = candidate(branch, { number: 51, state: 'CLOSED' });
  const openRegistered = candidate(branch, { number: 52 });

  for (const rows of [[closedOlder, openRegistered], [openRegistered, closedOlder]]) {
    assert.deepEqual(parseRemoteBatch(response([group(rows)]), REPOSITORY, [registered]), [
      { available: true, pr: { number: 52, state: 'open', headSha: HEAD, ci: 'passing' } },
    ]);
  }
});

test('validates unrelated merged PR metadata without binding it to the known PR head', () => {
  const branch = 'feature/known';
  const olderHead = 'd'.repeat(40);
  const olderMerged = candidate(branch, {
    number: 51,
    state: 'MERGED',
    headRefOid: olderHead,
    mergedAt: NOW,
    mergeCommit: { oid: MERGE },
    commits: { nodes: [{ commit: { oid: olderHead, statusCheckRollup: {
      state: 'SUCCESS',
      contexts: { nodes: [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }], pageInfo: { hasNextPage: false } },
    } } }] },
  });
  const registered = candidate(branch, { number: 52 });

  assert.deepEqual(parseRemoteBatch(response([group([olderMerged, registered])]), REPOSITORY, [item(branch, 52)]), [
    { available: true, pr: { number: 52, state: 'open', headSha: HEAD, ci: 'passing' } },
  ]);
});

test('holds ambiguous, incomplete, or invalid known-PR two-row pages', () => {
  const branch = 'feature/known';
  const registered = item(branch, 52);
  const target = candidate(branch, { number: 52 });
  const other = candidate(branch, { number: 51, state: 'CLOSED' });
  const rows = [
    [target, candidate(branch, { number: 52, state: 'CLOSED' })],
    [other, candidate(branch, { number: 53, state: 'CLOSED' })],
    [other, target, candidate(branch, { number: 53, state: 'CLOSED' })],
    [target, candidate(branch, { number: 51, state: 'CLOSED', headRefName: 'feature/other' })],
    [target, candidate(branch, { number: 51, state: 'CLOSED', isCrossRepository: true })],
    [target, candidate(branch, { number: 51, state: 'MERGED', mergedAt: NOW, mergeCommit: null })],
  ];
  for (const page of rows) {
    assert.equal(parseRemoteBatch(response([group(page)]), REPOSITORY, [registered])[0]?.available, false);
  }
  assert.equal(parseRemoteBatch(response([group([other, target], true)]), REPOSITORY, [registered])[0]?.available, false);
});

test('holds cross-alias reuse of a known PR number', () => {
  const knownBranch = 'feature/known';
  const result = parseRemoteBatch(response([
    group([candidate(knownBranch, { number: 52 }), candidate(knownBranch, { number: 51, state: 'CLOSED' })]),
    group([candidate('feature/neighbor', { number: 52 })]),
  ]), REPOSITORY, [item(knownBranch, 52), item('feature/neighbor')]);

  assert.equal(result[0]?.available, false);
  assert.equal(result[1]?.available, false);
});

test('rejects impossible merged timestamps and preserves valid UTC and offset timestamps', () => {
  const branch = 'feature/merged';
  const merged = (mergedAt: string): Record<string, unknown> => candidate(branch, {
    state: 'MERGED', mergedAt, mergeCommit: { oid: MERGE },
  });
  const created = item(branch, 17);
  const mergedItem: WorkItem = {
    ...created,
    kind: 'change',
    stage: 'review-passed',
    gate: {
      headSha: HEAD,
      treeSha: HEAD,
      baseSha: HEAD,
      policyHash: HEAD,
      summary: '',
      checks: [],
      ranAt: NOW,
    },
    verdict: { prRef: '17', verifierId: 'reviewer', decision: 'pass', headSha: HEAD, patchId: HEAD, recordedAt: NOW },
  };
  for (const timestamp of ['2026-02-30T12:00:00Z', '2026-01-01T24:01:00Z']) {
    assert.equal(parseRemoteBatch(response([group([merged(timestamp)])]), REPOSITORY, [mergedItem])[0]?.available, false);
  }
  for (const timestamp of ['2026-02-28T12:00:00Z', '2026-02-28T12:00:00+05:30']) {
    assert.deepEqual(parseRemoteBatch(response([group([merged(timestamp)])]), REPOSITORY, [mergedItem]), [
      { available: true, pr: { number: 17, state: 'merged', headSha: HEAD, ci: 'passing', mergeCommitSha: MERGE, mergedAt: timestamp } },
    ]);
  }
});
