import assert from 'node:assert/strict';
import test from 'node:test';
import { planNextRound } from './next-plan.js';
import { parseRoundSnapshot } from './round-snapshot.js';
import type { RoundSnapshot } from './round-snapshot.js';

const head = 'a'.repeat(40);
const snapshot = () => ({
  schemaVersion: 1, repo: 'example/repo', generation: 2, revision: 3, now: 100, intervalMs: 10, watchLimit: 2,
  work: {
    capacity: { design: 1, implement: 2, 'full-check': 1, review: 1, land: 1 },
    candidates: [{ id: 'candidate', priority: 1, queuedAt: 4, dependsOn: [], ownedPaths: ['src/a.ts'], features: ['api'], resources: ['cpu'], approved: true }],
    ledger: [{ id: 'old', state: 'done', ownedPaths: ['src/old.ts'], stage: 'review' }],
    queued: [],
  },
  watch: {
    previous: {
      entries: [{ repo: 'example/repo', pr: 1, head, mergeSha: null, attempt: 1, nextCheckAt: 101, reason: 'waiting' }],
      settled: [{ repo: 'example/repo', pr: 2, head: 'b'.repeat(40), mergeSha: null }],
    },
    targets: [{ repo: 'example/repo', pr: 2, head, mergeSha: null }],
    reads: [{ repo: 'example/repo', pr: 1, head, mergeSha: null, result: 'pending', attempt: 1 }],
  },
  notices: { observed: [{ target: 'job', sha: head, attempt: 1, decision: 'passed' }], delivered: [{ target: 'job', sha: head, attempt: 1, decision: 'passed', receipt: 'acknowledged' }] },
});

test('decodes a whole snapshot with optional scopes, null merge SHAs, receipts and changed heads', () => {
  const value = snapshot();
  const decoded = parseRoundSnapshot(value);
  assert.deepEqual(decoded, value);
  assert.equal(decoded.watch.reads[0]?.mergeSha, null);
  assert.notDeepEqual(decoded.watch.previous.settled[0], decoded.watch.targets?.[0]);
  const noTargets = { ...value, watch: { ...value.watch, targets: null } };
  assert.equal(parseRoundSnapshot(noTargets).watch.targets, null);
});

test('rejects missing and unknown fields at every object boundary', () => {
  const missing = snapshot();
  delete (missing.work.capacity as { design?: number }).design;
  assert.throws(() => parseRoundSnapshot(missing), /work\.capacity\.design/);
  const extra = snapshot();
  (extra.notices as { extra?: boolean }).extra = true;
  assert.throws(() => parseRoundSnapshot(extra), /notices/);
  const nested = snapshot();
  const nestedEntry = nested.watch.previous.entries[0];
  assert.ok(nestedEntry);
  (nestedEntry as { extra?: boolean }).extra = true;
  assert.throws(() => parseRoundSnapshot(nested), /watch\.previous\.entries/);
});

test('rejects invalid booleans, states, ranks, capacities, paths and clocks', () => {
  const badApproval = snapshot();
  const approvalCandidate = badApproval.work.candidates[0];
  assert.ok(approvalCandidate);
  (approvalCandidate as { approved: unknown }).approved = 'true';
  assert.throws(() => parseRoundSnapshot(badApproval), /approved/);
  const badState = snapshot();
  (badState.work.ledger[0] as { state: string }).state = 'mystery';
  assert.throws(() => parseRoundSnapshot(badState), /state/);
  const badRank = snapshot();
  (badRank.work.candidates[0] as { priority: number }).priority = Number.MAX_SAFE_INTEGER + 1;
  assert.throws(() => parseRoundSnapshot(badRank), /priority/);
  const badCapacity = snapshot();
  (badCapacity.work.capacity as { land: unknown }).land = true;
  assert.throws(() => parseRoundSnapshot(badCapacity), /capacity\.land/);
  const badPath = snapshot();
  (badPath.work.candidates[0] as { ownedPaths: string[] }).ownedPaths = ['src/../secret'];
  assert.throws(() => parseRoundSnapshot(badPath), /ownedPaths/);
  const overflow = snapshot();
  overflow.now = Number.MAX_SAFE_INTEGER;
  assert.throws(() => parseRoundSnapshot(overflow), /now/);
});

test('rejects mixed repositories, duplicate work IDs and conflicting observations', () => {
  const mixed = snapshot();
  (mixed.watch.reads[0] as { repo: string }).repo = 'other/repo';
  assert.throws(() => parseRoundSnapshot(mixed), /watch\.reads/);
  const duplicate = snapshot();
  const duplicateCandidate = duplicate.work.candidates[0];
  assert.ok(duplicateCandidate);
  duplicate.work.candidates.push({ ...duplicateCandidate });
  assert.throws(() => parseRoundSnapshot(duplicate), /candidate/);
  const conflict = snapshot();
  const conflictingRead = conflict.watch.reads[0];
  assert.ok(conflictingRead);
  conflict.watch.reads.push({ ...conflictingRead, result: 'settled' });
  assert.throws(() => parseRoundSnapshot(conflict), /watch\.reads/);
});

test('allows identical repeated reads and notices without mutating input', () => {
  const value = snapshot();
  const read = value.watch.reads[0];
  const notice = value.notices.observed[0];
  assert.ok(read);
  assert.ok(notice);
  value.watch.reads.push({ ...read });
  value.notices.observed.push({ ...notice });
  const before = structuredClone(value);
  assert.deepEqual(parseRoundSnapshot(value), before);
  assert.deepEqual(value, before);
});

test('rejects every Unicode control code point in text without mutating input', () => {
  const controlPoints = [...Array(32).keys(), ...Array.from({ length: 33 }, (_, index) => index + 127)];
  for (const codePoint of controlPoints) {
    const value = snapshot();
    const candidate = value.work.candidates[0];
    assert.ok(candidate);
    candidate.id = `candidate${String.fromCodePoint(codePoint)}id`;
    const before = structuredClone(value);
    assert.throws(() => parseRoundSnapshot(value), /work\.candidates\[0\]\.id/);
    assert.deepEqual(value, before);
  }
});

test('preserves Japanese, Unicode, punctuation and characters adjacent to controls', () => {
  const value = snapshot();
  const candidate = value.work.candidates[0];
  assert.ok(candidate);
  candidate.id = '日本語🧪!_v1.2';
  assert.equal(parseRoundSnapshot(value).work.candidates[0]?.id, candidate.id);
  candidate.id = 'a\u00a0\u00a1b';
  assert.equal(parseRoundSnapshot(value).work.candidates[0]?.id, candidate.id);
});

test('rejects missing nested fields and malformed notice and watch identifiers', () => {
  const missingCandidate = snapshot();
  delete (missingCandidate.work.candidates[0] as { approved?: boolean }).approved;
  assert.throws(() => parseRoundSnapshot(missingCandidate), /work\.candidates\[0\]\.approved/);
  const missingWatch = snapshot();
  delete (missingWatch.watch.previous.entries[0] as { reason?: string }).reason;
  assert.throws(() => parseRoundSnapshot(missingWatch), /watch\.previous\.entries\[0\]\.reason/);
  const badSha = snapshot();
  (badSha.notices.observed[0] as { sha: string }).sha = 'A'.repeat(40);
  assert.throws(() => parseRoundSnapshot(badSha), /notices\.observed\[0\]\.sha/);
  const badTarget = snapshot();
  (badTarget.watch.targets?.[0] as { repo: string }).repo = ' other/repo';
  assert.throws(() => parseRoundSnapshot(badTarget), /watch\.targets/);
  const badReceipt = snapshot();
  (badReceipt.notices.delivered[0] as { receipt: string }).receipt = 'delivered';
  assert.throws(() => parseRoundSnapshot(badReceipt), /notices\.delivered\[0\]\.receipt/);
});

test('decodes optional worker limits without synthesizing omitted values', () => {
  const omitted = parseRoundSnapshot(snapshot());
  assert.equal(Object.hasOwn(omitted.work, 'workerLimit'), false);
  assert.deepEqual(Object.keys(omitted.work), ['capacity', 'candidates', 'ledger', 'queued']);
  for (const workerLimit of [0, 1, Number.MAX_SAFE_INTEGER]) {
    const value = snapshot();
    (value.work as Record<string, unknown>).workerLimit = workerLimit;
    const decoded = parseRoundSnapshot(value);
    assert.equal(Object.hasOwn(decoded.work, 'workerLimit'), true);
    assert.deepEqual(Object.keys(decoded.work), ['capacity', 'candidates', 'ledger', 'queued', 'workerLimit']);
    assert.equal(decoded.work.workerLimit, workerLimit);
  }
});

test('rejects invalid optional worker limits and unknown work fields', () => {
  for (const workerLimit of [undefined, null, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '1']) {
    const value = snapshot();
    (value.work as Record<string, unknown>).workerLimit = workerLimit;
    assert.throws(() => parseRoundSnapshot(value), /work\.workerLimit/);
  }
  const sibling = snapshot();
  (sibling.work as Record<string, unknown>).other = true;
  assert.throws(() => parseRoundSnapshot(sibling), /work/);
  const root = snapshot();
  (root as Record<string, unknown>).other = true;
  assert.throws(() => parseRoundSnapshot(root), /snapshot/);
});

test('worker limits cap combined implementation and review admissions through the snapshot planner', () => {
  const work: RoundSnapshot['work'] = {
    capacity: { design: 1, implement: 2, 'full-check': 1, review: 2, land: 1 },
    candidates: [{ id: 'implement', priority: 0, queuedAt: 0, dependsOn: [], ownedPaths: ['src/implement.ts'], approved: true }],
    ledger: [{ id: 'review', state: 'waiting-pr', ownedPaths: ['src/review.ts'], stage: 'review' }],
    queued: [{ id: 'review', stage: 'review', priority: 1, queuedAt: 1 }],
  };
  const input = (workerLimit?: number): unknown => ({ ...snapshot(), work: { ...work, ...(workerLimit === undefined ? {} : { workerLimit }) } });
  const uncapped = planNextRound(input());
  assert.deepEqual(uncapped.work.ready.map(({ id, reason }) => ({ id, reason })), [{ id: 'implement', reason: 'ready' }]);
  assert.deepEqual(uncapped.work.stages, [{ id: 'review', stage: 'review', decision: 'start' }]);

  const capped = planNextRound(input(1));
  assert.equal(capped.work.ready.filter(({ reason }) => reason === 'ready').length +
    capped.work.stages.filter(({ decision }) => decision === 'start').length, 1);

  const blocked = planNextRound(input(0));
  assert.equal(blocked.work.ready.some(({ reason }) => reason === 'ready'), false);
  assert.equal(blocked.work.stages.some(({ decision }) => decision === 'start'), false);
});

test('rejects duplicate PR entries, settled active keys and attempt overflow', () => {
  const duplicateEntry = snapshot();
  const active = duplicateEntry.watch.previous.entries[0];
  assert.ok(active);
  duplicateEntry.watch.previous.entries.push({ ...active });
  assert.throws(() => parseRoundSnapshot(duplicateEntry), /watch\.previous\.entries/);
  const settledActive = snapshot();
  const activeTarget = settledActive.watch.previous.entries[0];
  assert.ok(activeTarget);
  settledActive.watch.previous.settled.push({ repo: activeTarget.repo, pr: activeTarget.pr, head: activeTarget.head, mergeSha: activeTarget.mergeSha });
  assert.throws(() => parseRoundSnapshot(settledActive), /watch\.previous/);
  const overflow = snapshot();
  (overflow.watch.reads[0] as { attempt: number }).attempt = Number.MAX_SAFE_INTEGER;
  assert.throws(() => parseRoundSnapshot(overflow), /watch\.reads\[0\]/);
});
