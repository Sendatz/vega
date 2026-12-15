import assert from 'node:assert/strict';
import test from 'node:test';
import { selectReadyWork, type LedgerWork, type ReadyCandidate } from './ready-work.js';
import { partitionTaskWaves } from './task-wave-planner.js';

function candidate(id: string, options: Partial<ReadyCandidate> = {}): ReadyCandidate {
  return { id, dependsOn: [], ownedPaths: [`src/${id}.ts`], approved: true, ...options };
}

function ledgerWork(id: string, state: LedgerWork['state'], options: Partial<LedgerWork> = {}): LedgerWork {
  return { id, state, ownedPaths: [`src/${id}.ts`], ...options };
}

function readyIds(decisions: ReturnType<typeof selectReadyWork>): string[] {
  return decisions.filter((decision) => decision.reason === 'ready').map((decision) => decision.id);
}

test('shared feature and resource tokens block disjoint candidates in separate namespaces', () => {
  const decisions = selectReadyWork([
    candidate('first', { features: ['auth'], resources: ['db:main'] }),
    candidate('same-feature', { features: ['auth'] }),
    candidate('same-resource', { resources: ['db:main'] }),
    candidate('cross-namespace', { features: ['db:main'], resources: ['auth'] }),
  ], [], 4);
  assert.deepEqual(decisions.map(({ reason }) => reason), ['ready', 'feature-busy', 'resource-busy', 'ready']);
});

test('a candidate rejected for a shared feature does not block later compatible work', () => {
  const decisions = selectReadyWork([
    candidate('first', { features: ['auth'] }),
    candidate('blocked', { features: ['auth'], resources: ['cache'] }),
    candidate('third', { resources: ['cache'] }),
  ], [], 3);
  assert.deepEqual(readyIds(decisions), ['first', 'third']);
});

test('path collisions take precedence over feature and resource collisions', () => {
  const decisions = selectReadyWork([
    candidate('first', { ownedPaths: ['src/shared.ts'], features: ['auth'], resources: ['db'] }),
    candidate('second', { ownedPaths: ['src/shared.ts'], features: ['auth'], resources: ['db'] }),
  ], [], 2);
  assert.deepEqual(decisions.map(({ reason }) => reason), ['ready', 'path-busy']);
});

test('all non-done ledger entries reserve their features and resources', () => {
  const decisions = selectReadyWork([
    candidate('held-feature', { features: ['auth'] }),
    candidate('waiting-resource', { resources: ['port:3000'] }),
    candidate('done-feature', { features: ['done-feature'] }),
    candidate('done-resource', { resources: ['done-resource'] }),
  ], [
    ledgerWork('held', 'held', { features: ['auth'] }),
    ledgerWork('waiting', 'waiting-pr', { resources: ['port:3000'] }),
    ledgerWork('done', 'done', { features: ['done-feature'], resources: ['done-resource'] }),
  ], 4);
  assert.deepEqual(decisions.map(({ reason }) => reason), ['feature-busy', 'resource-busy', 'ready', 'ready']);
});

test('tokens are exact, case-sensitive, distinct by namespace, and tolerate duplicates', () => {
  const tokens = ['Auth', 'Auth', ' db '];
  const decisions = selectReadyWork([
    candidate('first', { features: tokens, resources: ['only-resource'] }),
    candidate('same', { features: ['Auth'] }),
    candidate('case', { features: ['auth'] }),
    candidate('spacing', { features: ['db'] }),
    candidate('cross', { resources: ['Auth'], features: ['unique'] }),
  ], [], 5);
  assert.deepEqual(decisions.map(({ reason }) => reason), ['ready', 'feature-busy', 'ready', 'ready', 'ready']);
  assert.deepEqual(tokens, ['Auth', 'Auth', ' db ']);
});

test('malformed feature and resource lists identify their field and id', () => {
  const badCandidates = [
    { ...candidate('candidate-array'), features: 'auth' },
    { ...candidate('candidate-item'), resources: [''] },
  ] as unknown as readonly ReadyCandidate[];
  const badLedger = [
    { ...ledgerWork('ledger-array', 'done'), resources: null },
    { ...ledgerWork('ledger-item', 'done'), features: [' \t'] },
  ] as unknown as readonly LedgerWork[];
  assert.throws(() => selectReadyWork(badCandidates, [], 0), /candidate-array.*features/);
  assert.throws(() => selectReadyWork([badCandidates[1] as ReadyCandidate], [], 0), /candidate-item.*resources/);
  assert.throws(() => selectReadyWork([], [badLedger[0] as LedgerWork], 0), /ledger-array.*resources/);
  assert.throws(() => selectReadyWork([], [badLedger[1] as LedgerWork], 0), /ledger-item.*features/);
  const sparse = { ...candidate('sparse'), features: new Array(1) } as unknown as ReadyCandidate;
  assert.throws(() => selectReadyWork([sparse], [], 0), /sparse.*features/);
});

test('validates every input before selection even when no slots are available', () => {
  const badCandidate = { ...candidate('late'), resources: [false] } as unknown as ReadyCandidate;
  assert.throws(() => selectReadyWork([candidate('first'), badCandidate], [], 0), /late.*resources/);
  const badLedger = { ...ledgerWork('ledger', 'done'), features: [''] } as unknown as LedgerWork;
  assert.throws(() => selectReadyWork([], [badLedger], 0), /ledger.*features/);
});

test('capacity must be a non-negative safe integer', () => {
  for (const capacity of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => selectReadyWork([], [], capacity), /capacity.*non-negative safe integer/);
  }
  assert.deepEqual(selectReadyWork([], [], 0), []);
});

test('selection matches the first wave for approved compatible inputs', () => {
  const candidates = [
    candidate('a', { features: ['auth'] }),
    candidate('b', { resources: ['db'] }),
    candidate('c', { features: ['auth'] }),
    candidate('d'),
  ];
  const selected = readyIds(selectReadyWork(candidates, [], candidates.length));
  const firstWave = partitionTaskWaves(candidates.map((work) => ({
    id: work.id,
    paths: work.ownedPaths,
    ...(work.features ? { features: work.features } : {}),
    ...(work.resources ? { resources: work.resources } : {}),
  })))[0];
  assert.deepEqual(selected, firstWave?.tasks.map((work) => work.id));
});
