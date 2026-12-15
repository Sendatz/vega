import assert from 'node:assert/strict';
import test from 'node:test';
import { planWorkRound, type RoundInput, type RoundLedger, type RankedReady } from './work-round.js';
import type { StageSlots, WorkStageSlot } from './stage-capacity.js';
import type { ReadyDecision } from './ready-work.js';

const CAPACITY: StageSlots = Object.freeze({ design: 1, implement: 2, 'full-check': 1, review: 1, land: 1 });

const candidate = (id: string, priority = 1, queuedAt = 100, extra: Partial<RankedReady> = {}): RankedReady =>
  Object.freeze({ id, priority, queuedAt, dependsOn: [], ownedPaths: [`src/${id}.ts`], approved: true, ...extra });

const ledgerWork = (id: string, state: RoundLedger['state'], stage: WorkStageSlot, ownedPaths = [`src/${id}.ts`]): RoundLedger =>
  Object.freeze({ id, state, stage, ownedPaths });

const input = (overrides: Partial<RoundInput> = {}): RoundInput => ({
  capacity: CAPACITY,
  candidates: [],
  ledger: [],
  queued: [],
  ...overrides,
});

const ready = (result: readonly ReadyDecision[]) => result.map(({ id, reason }) => [id, reason]);
const stages = (result: ReturnType<typeof planWorkRound>['stages']) => result.map(({ id, stage, decision }) => [id, stage, decision]);

test('subtracts running implementation work exactly once before ready admission', () => {
  const result = planWorkRound(input({
    ledger: [ledgerWork('running', 'running', 'implement'), ledgerWork('check', 'running', 'full-check')],
    candidates: [candidate('b', 2), candidate('a', 1)],
  }));
  assert.equal(result.free.implement, 1);
  assert.deepEqual(ready(result.ready), [['a', 'ready'], ['b', 'no-slot']]);
});

test('a full implementation stage admits no additional candidate', () => {
  const result = planWorkRound(input({
    capacity: { ...CAPACITY, implement: 1 },
    ledger: [ledgerWork('running', 'running', 'implement')],
    candidates: [candidate('next')],
  }));
  assert.equal(result.free.implement, 0);
  assert.deepEqual(ready(result.ready), [['next', 'no-slot']]);
});

test('a candidate already represented in the ledger is registered without rejecting the round', () => {
  const result = planWorkRound(input({
    candidates: [candidate('active')],
    ledger: [ledgerWork('active', 'running', 'implement')],
  }));
  assert.deepEqual(ready(result.ready), [['active', 'registered']]);
});

test('waiting PRs reserve paths but do not consume stage capacity', () => {
  const result = planWorkRound(input({
    ledger: [ledgerWork('pr', 'waiting-pr', 'implement', ['src/shared.ts'])],
    candidates: [candidate('next', 1, 100, { ownedPaths: ['src/next.ts'] }), candidate('overlap', 2, 200, { ownedPaths: ['src/shared.ts'] })],
  }));
  assert.equal(result.free.implement, CAPACITY.implement);
  assert.deepEqual(ready(result.ready), [['next', 'ready'], ['overlap', 'path-busy']]);
});

test('keeps feature and resource conflicts visible in ranked readiness results', () => {
  const result = planWorkRound(input({
    candidates: [
      candidate('resource', 1, 10, { resources: ['gpu'] }),
      candidate('feature', 2, 10, { features: ['api'] }),
    ],
    ledger: [ledgerWork('active', 'running', 'review', ['src/active.ts']), {
      ...ledgerWork('busy', 'held', 'design', ['src/busy.ts']), features: ['api'], resources: ['gpu'],
    }],
  }));
  assert.deepEqual(ready(result.ready), [['resource', 'resource-busy'], ['feature', 'feature-busy']]);
});

test('preserves approval and dependency blockers in the ranked list', () => {
  const result = planWorkRound(input({
    ledger: [ledgerWork('held', 'held', 'implement')],
    candidates: [
      candidate('unapproved', 2, 10, { approved: false }),
      candidate('unknown', 1, 10, { dependsOn: ['missing'] }),
      candidate('held-dependency', 3, 10, { dependsOn: ['held'] }),
    ],
  }));
  assert.deepEqual(ready(result.ready), [
    ['unknown', 'unknown-dependency'], ['unapproved', 'unapproved'], ['held-dependency', 'held-dependency'],
  ]);
});

test('orders ready and staged decisions by priority, queue time, and lexical id independent of input order', () => {
  const candidates = [candidate('z', 1, 10), candidate('a', 1, 10), candidate('early', 1, 5)];
  const queued = [
    { id: 'z-pr', stage: 'review' as const, priority: 1, queuedAt: 10 },
    { id: 'a-pr', stage: 'review' as const, priority: 1, queuedAt: 10 },
    { id: 'early-pr', stage: 'review' as const, priority: 1, queuedAt: 5 },
  ];
  const ledger = queued.map(({ id, stage }) => ledgerWork(id, 'waiting-pr', stage));
  const result = planWorkRound(input({ candidates, queued, ledger }));
  assert.deepEqual(ready(result.ready).map(([id]) => id), ['early', 'a', 'z']);
  assert.deepEqual(stages(result.stages).map(([id]) => id), ['early-pr', 'a-pr', 'z-pr']);
  assert.deepEqual(result.first, { id: 'early', stage: 'implement' });
});

test('starts queued checks within stage capacity and leaves excess checks waiting', () => {
  const queued = ['a', 'b', 'c'].map((id, index) => ({ id, stage: 'full-check' as const, priority: index + 1, queuedAt: index }));
  const ledger = queued.map(({ id, stage }) => ledgerWork(id, 'waiting-pr', stage));
  const result = planWorkRound(input({ capacity: { ...CAPACITY, 'full-check': 1 }, queued, ledger }));
  assert.deepEqual(stages(result.stages), [
    ['a', 'full-check', 'start'], ['b', 'full-check', 'wait'], ['c', 'full-check', 'wait'],
  ]);
  assert.equal(result.first?.id, 'a');
});

test('selects the first admission globally across stages', () => {
  const queued = [{ id: 'pr', stage: 'review' as const, priority: 1, queuedAt: 20 }];
  const result = planWorkRound(input({
    candidates: [candidate('ready', 1, 10)],
    queued,
    ledger: [ledgerWork('pr', 'waiting-pr', 'review')],
  }));
  assert.deepEqual(result.first, { id: 'ready', stage: 'implement' });
});

test('returns null first when all stage and readiness decisions are blocked', () => {
  const queued = [{ id: 'pr', stage: 'review' as const, priority: 1, queuedAt: 20 }];
  const result = planWorkRound(input({
    capacity: { ...CAPACITY, review: 0 },
    candidates: [candidate('blocked', 1, 10, { approved: false })],
    queued,
    ledger: [ledgerWork('pr', 'waiting-pr', 'review')],
  }));
  assert.equal(result.first, null);
});

test('allows a queued land operation without treating land capacity as a boolean', () => {
  const queued = [{ id: 'merge', stage: 'land' as const, priority: 1, queuedAt: 1 }];
  const result = planWorkRound(input({ queued, ledger: [ledgerWork('merge', 'waiting-pr', 'land')] }));
  assert.deepEqual(stages(result.stages), [['merge', 'land', 'start']]);
});

test('rejects duplicate or empty ids within each input list', () => {
  assert.throws(() => planWorkRound(input({ candidates: [candidate('x'), candidate('x')] })), /duplicate candidate id/);
  assert.throws(() => planWorkRound(input({ candidates: [candidate(' ')] })), /non-empty/);
  const duplicateLedger = [ledgerWork('x', 'held', 'implement'), ledgerWork('x', 'done', 'implement')];
  assert.throws(() => planWorkRound(input({ ledger: duplicateLedger })), /duplicate ledger id/);
  assert.throws(() => planWorkRound(input({ queued: [
    { id: 'x', stage: 'review', priority: 1, queuedAt: 0 }, { id: 'x', stage: 'review', priority: 2, queuedAt: 1 },
  ] })), /duplicate queued id/);
});

test('rejects invalid rank, time, capacity, stage, and ledger states', () => {
  assert.throws(() => planWorkRound(input({ candidates: [candidate('x', -1)] })), /priority/);
  assert.throws(() => planWorkRound(input({ candidates: [candidate('x', 1, Number.NaN)] })), /queuedAt/);
  assert.throws(() => planWorkRound(input({ capacity: { ...CAPACITY, implement: -1 } })), /capacity/);
  assert.throws(() => planWorkRound(input({ capacity: { ...CAPACITY, land: 1.5 } })), /capacity/);
  assert.throws(() => planWorkRound(input({ queued: [{ id: 'x', stage: 'unknown' as WorkStageSlot, priority: 0, queuedAt: 0 }] })), /stage/);
  assert.throws(() => planWorkRound(input({ ledger: [{ ...ledgerWork('x', 'held', 'review'), stage: 'unknown' as WorkStageSlot }] })), /stage/);
  assert.throws(() => planWorkRound(input({ ledger: [{ ...ledgerWork('x', 'held', 'review'), state: 'unknown' } as unknown as RoundLedger] })), /state/);
});

test('requires queued work to match a waiting PR and its recorded non-implementation stage', () => {
  const queued = [{ id: 'x', stage: 'review' as const, priority: 1, queuedAt: 1 }];
  assert.throws(() => planWorkRound(input({ queued })), /waiting-pr/);
  assert.throws(() => planWorkRound(input({ queued, ledger: [ledgerWork('x', 'held', 'review')] })), /waiting-pr/);
  assert.throws(() => planWorkRound(input({ queued, ledger: [ledgerWork('x', 'waiting-pr', 'design')] })), /stage/);
  assert.throws(() => planWorkRound(input({
    queued: [{ id: 'x', stage: 'implement', priority: 1, queuedAt: 1 }],
    ledger: [ledgerWork('x', 'waiting-pr', 'implement')],
  })), /implementation/);
});

test('does not mutate the input collections', () => {
  const candidates = Object.freeze([candidate('b', 2), candidate('a', 1)]);
  const ledger = Object.freeze([ledgerWork('pr', 'waiting-pr', 'review')]);
  const queued = Object.freeze([{ id: 'pr', stage: 'review' as const, priority: 1, queuedAt: 1 }]);
  const result = planWorkRound(input({ candidates, ledger, queued }));
  assert.deepEqual(candidates.map(({ id }) => id), ['b', 'a']);
  assert.deepEqual(ledger.map(({ id }) => id), ['pr']);
  assert.deepEqual(queued.map(({ id }) => id), ['pr']);
  assert.deepEqual(result.free, { design: 1, implement: 2, 'full-check': 1, review: 1, land: 1 });
});
