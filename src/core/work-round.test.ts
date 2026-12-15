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

const inputWithWorkerLimit = (workerLimit: unknown, overrides: Partial<RoundInput> = {}): RoundInput =>
  ({ ...input(overrides), workerLimit } as unknown as RoundInput);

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

test('skips queued work that conflicts with running work and admits a later disjoint row', () => {
  const queued = [
    { id: 'b', stage: 'full-check' as const, priority: 1, queuedAt: 1 },
    { id: 'c', stage: 'review' as const, priority: 2, queuedAt: 1 },
    { id: 'd', stage: 'full-check' as const, priority: 3, queuedAt: 1 },
  ];
  const ledger: RoundLedger[] = [
    { ...ledgerWork('active', 'running', 'implement', ['src/shared']), features: ['shared'], resources: ['shared'] },
    { ...ledgerWork('b', 'waiting-pr', 'full-check', ['src/shared/file.ts']), resources: ['shared'] },
    { ...ledgerWork('c', 'waiting-pr', 'review', ['src/c.ts']), features: ['shared'] },
    ledgerWork('d', 'waiting-pr', 'full-check', ['src/d.ts']),
  ];
  const result = planWorkRound(input({ queued, ledger }));
  assert.deepEqual(stages(result.stages), [
    ['b', 'full-check', 'wait'], ['c', 'review', 'wait'], ['d', 'full-check', 'start'],
  ]);
});

test('earlier admitted queued work reserves its scope across stages', () => {
  const queued = [
    { id: 'first', stage: 'full-check' as const, priority: 1, queuedAt: 1 },
    { id: 'second', stage: 'review' as const, priority: 2, queuedAt: 1 },
    { id: 'disjoint', stage: 'review' as const, priority: 3, queuedAt: 1 },
  ];
  const ledger: RoundLedger[] = [
    ledgerWork('first', 'waiting-pr', 'full-check', ['src/a']),
    ledgerWork('second', 'waiting-pr', 'review', ['src/a/child']),
    ledgerWork('disjoint', 'waiting-pr', 'review', ['lib/disjoint']),
  ];
  const result = planWorkRound(input({ queued, ledger }));
  assert.deepEqual(stages(result.stages), [
    ['first', 'full-check', 'start'], ['second', 'review', 'wait'], ['disjoint', 'review', 'start'],
  ]);
});

test('retains getter-backed queued scope when reserving an admitted row', () => {
  const queued = [
    { id: 'first', stage: 'full-check' as const, priority: 1, queuedAt: 1 },
    { id: 'second', stage: 'review' as const, priority: 2, queuedAt: 1 },
  ];
  const cases: readonly [string, Pick<RoundLedger, 'ownedPaths' | 'features' | 'resources'>, Pick<RoundLedger, 'ownedPaths' | 'features' | 'resources'>][] = [
    ['resources', { ownedPaths: ['src/first.ts'], resources: ['gpu'] }, { ownedPaths: ['src/second.ts'], resources: ['gpu'] }],
    ['features', { ownedPaths: ['src/first.ts'], features: ['api'] }, { ownedPaths: ['src/second.ts'], features: ['api'] }],
    ['ownedPaths', { ownedPaths: ['src/shared'] }, { ownedPaths: ['src/shared/file.ts'] }],
  ];
  for (const [scope, fields, secondFields] of cases) {
    const first = ledgerWork('first', 'waiting-pr', 'full-check', ['src/first.ts']);
    const backing = { ...first, ...fields };
    const getterBacked: RoundLedger = { ...first, ...fields };
    const getterField = scope as keyof typeof fields;
    Object.defineProperty(getterBacked, getterField, {
      enumerable: false,
      get: () => fields[getterField],
    });
    const second = { ...ledgerWork('second', 'waiting-pr', 'review'), ...secondFields };
    const plain = planWorkRound(input({ queued, ledger: [backing, second] }));
    const actual = planWorkRound(input({ queued, ledger: [getterBacked, second] }));
    assert.deepEqual(actual.stages, plain.stages, scope);
    assert.deepEqual(stages(actual.stages), [
      ['first', 'full-check', 'start'], ['second', 'review', 'wait'],
    ], scope);
  }
});

test('preserves resource-only queued conflicts across stages and keeps feature-resource pairs disjoint', () => {
  const queued = [
    { id: 'first', stage: 'full-check' as const, priority: 1, queuedAt: 1 },
    { id: 'second', stage: 'review' as const, priority: 2, queuedAt: 1 },
  ];
  const first = ledgerWork('first', 'waiting-pr', 'full-check', ['src/first.ts']);
  const second = ledgerWork('second', 'waiting-pr', 'review', ['src/second.ts']);
  const resourceConflict = planWorkRound(input({
    queued,
    ledger: [{ ...first, resources: ['gpu'] }, { ...second, resources: ['gpu'] }],
  }));
  assert.deepEqual(stages(resourceConflict.stages), [
    ['first', 'full-check', 'start'], ['second', 'review', 'wait'],
  ]);
  const distinctKinds = planWorkRound(input({
    queued,
    ledger: [{ ...first, features: ['gpu'] }, { ...second, resources: ['gpu'] }],
  }));
  assert.deepEqual(stages(distinctKinds.stages), [
    ['first', 'full-check', 'start'], ['second', 'review', 'start'],
  ]);
});

test('non-queued held and waiting PR rows reserve scope while disjoint stages proceed', () => {
  const queued = [
    { id: 'held-conflict', stage: 'review' as const, priority: 1, queuedAt: 1 },
    { id: 'pr-conflict', stage: 'full-check' as const, priority: 2, queuedAt: 1 },
    { id: 'clear', stage: 'review' as const, priority: 3, queuedAt: 1 },
  ];
  const ledger: RoundLedger[] = [
    ledgerWork('held', 'held', 'design', ['src/held']),
    { ...ledgerWork('pr', 'waiting-pr', 'implement', ['src/pr.ts']), features: ['busy'] },
    ledgerWork('held-conflict', 'waiting-pr', 'review', ['src/held/child']),
    { ...ledgerWork('pr-conflict', 'waiting-pr', 'full-check', ['src/elsewhere']), features: ['busy'] },
    ledgerWork('clear', 'waiting-pr', 'review', ['docs/clear']),
  ];
  const result = planWorkRound(input({ queued, ledger }));
  assert.deepEqual(stages(result.stages), [
    ['held-conflict', 'review', 'wait'], ['pr-conflict', 'full-check', 'wait'], ['clear', 'review', 'start'],
  ]);
});

test('a queued row without a stage slot cannot reserve scope from a lower ranked row', () => {
  const queued = [
    { id: 'no-slot', stage: 'full-check' as const, priority: 1, queuedAt: 1 },
    { id: 'available', stage: 'review' as const, priority: 2, queuedAt: 1 },
  ];
  const ledger: RoundLedger[] = [
    ledgerWork('no-slot', 'waiting-pr', 'full-check', ['src/same']),
    ledgerWork('available', 'waiting-pr', 'review', ['src/same']),
  ];
  const result = planWorkRound(input({ capacity: { ...CAPACITY, 'full-check': 0 }, queued, ledger }));
  assert.deepEqual(stages(result.stages), [
    ['no-slot', 'full-check', 'wait'], ['available', 'review', 'start'],
  ]);
});

test('queued admission is stable under input permutations and leaves inputs frozen', () => {
  const queued = Object.freeze([
    Object.freeze({ id: 'z', stage: 'review' as const, priority: 1, queuedAt: 1 }),
    Object.freeze({ id: 'a', stage: 'review' as const, priority: 1, queuedAt: 1 }),
    Object.freeze({ id: 'later', stage: 'full-check' as const, priority: 2, queuedAt: 1 }),
  ]);
  const ledger = Object.freeze(queued.map(({ id, stage }) => ledgerWork(id, 'waiting-pr', stage)));
  const forward = planWorkRound(input({ queued, ledger }));
  const reverse = planWorkRound(input({ queued: [...queued].reverse(), ledger: [...ledger].reverse() }));
  assert.deepEqual(stages(forward.stages), [['a', 'review', 'start'], ['z', 'review', 'wait'], ['later', 'full-check', 'start']]);
  assert.deepEqual(reverse.stages, forward.stages);
  assert.deepEqual(queued.map(({ id }) => id), ['z', 'a', 'later']);
  assert.deepEqual(ledger.map(({ id }) => id), ['z', 'a', 'later']);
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

test('caps implementation and review free slots by running shared workers only', () => {
  const result = planWorkRound(inputWithWorkerLimit(3, {
    capacity: { ...CAPACITY, implement: 4, review: 4 },
    ledger: [
      ledgerWork('impl-1', 'running', 'implement'),
      ledgerWork('impl-2', 'running', 'implement'),
      ledgerWork('impl-3', 'running', 'implement'),
      ledgerWork('pr', 'waiting-pr', 'review'),
      ledgerWork('held', 'held', 'implement'),
      ledgerWork('done', 'done', 'review'),
    ],
    candidates: [candidate('next')],
    queued: [{ id: 'pr', stage: 'review', priority: 1, queuedAt: 1 }],
  }));
  assert.deepEqual(result.free, { design: 1, implement: 0, 'full-check': 1, review: 0, land: 1 });
  assert.deepEqual(ready(result.ready), [['next', 'no-slot']]);
  assert.deepEqual(stages(result.stages), [['pr', 'review', 'wait']]);
});

test('held work and waiting PRs do not consume shared workers', () => {
  const result = planWorkRound(inputWithWorkerLimit(1, {
    capacity: { ...CAPACITY, implement: 1 },
    candidates: [candidate('impl', 1, 1)],
    queued: [{ id: 'review', stage: 'review', priority: 2, queuedAt: 1 }],
    ledger: [
      ledgerWork('held', 'held', 'implement'),
      ledgerWork('review', 'waiting-pr', 'review'),
      ledgerWork('done', 'done', 'review'),
    ],
  }));
  assert.deepEqual(result.free, { design: 1, implement: 1, 'full-check': 1, review: 1, land: 1 });
  assert.deepEqual(ready(result.ready), [['impl', 'ready']]);
  assert.deepEqual(stages(result.stages), [['review', 'review', 'wait']]);
});

test('lets an eligible review use a shared slot when the higher ranked implementation is blocked', () => {
  const result = planWorkRound(inputWithWorkerLimit(1, {
    capacity: { ...CAPACITY, implement: 1 },
    candidates: [candidate('unapproved', 1, 1, { approved: false })],
    queued: [{ id: 'review', stage: 'review', priority: 2, queuedAt: 1 }],
    ledger: [ledgerWork('review', 'waiting-pr', 'review')],
  }));
  assert.deepEqual(ready(result.ready), [['unapproved', 'unapproved']]);
  assert.deepEqual(stages(result.stages), [['review', 'review', 'start']]);
  assert.deepEqual(result.first, { id: 'review', stage: 'review' });
});

test('arbitrates ready implementations and reviews together by their shared rank', () => {
  const implementationFirst = planWorkRound(inputWithWorkerLimit(1, {
    capacity: { ...CAPACITY, implement: 1 },
    candidates: [candidate('impl', 1, 10)],
    queued: [{ id: 'review', stage: 'review', priority: 2, queuedAt: 10 }],
    ledger: [ledgerWork('review', 'waiting-pr', 'review')],
  }));
  assert.deepEqual(ready(implementationFirst.ready), [['impl', 'ready']]);
  assert.deepEqual(stages(implementationFirst.stages), [['review', 'review', 'wait']]);

  const reviewFirst = planWorkRound(inputWithWorkerLimit(1, {
    capacity: { ...CAPACITY, implement: 1 },
    candidates: [candidate('impl', 2, 10)],
    queued: [{ id: 'review', stage: 'review', priority: 1, queuedAt: 10 }],
    ledger: [ledgerWork('review', 'waiting-pr', 'review')],
  }));
  assert.deepEqual(ready(reviewFirst.ready), [['impl', 'no-slot']]);
  assert.deepEqual(stages(reviewFirst.stages), [['review', 'review', 'start']]);
});

test('a shared worker veto on review leaves independent full-check and land work eligible', () => {
  const queued = [
    { id: 'review', stage: 'review' as const, priority: 1, queuedAt: 1 },
    { id: 'full', stage: 'full-check' as const, priority: 2, queuedAt: 1 },
    { id: 'land', stage: 'land' as const, priority: 3, queuedAt: 1 },
  ];
  const result = planWorkRound(inputWithWorkerLimit(1, {
    ledger: [
      ledgerWork('running', 'running', 'implement'),
      ...queued.map(({ id, stage }) => ledgerWork(id, 'waiting-pr', stage)),
    ],
    queued,
  }));
  assert.deepEqual(stages(result.stages), [
    ['review', 'review', 'wait'], ['full', 'full-check', 'start'], ['land', 'land', 'start'],
  ]);
});

test('preserves omitted-limit results and is stable under shared candidate permutations', () => {
  const base = input({
    candidates: [candidate('impl', 1, 10)],
    queued: [{ id: 'review', stage: 'review', priority: 2, queuedAt: 10 }],
    ledger: [ledgerWork('review', 'waiting-pr', 'review')],
  });
  assert.deepEqual(planWorkRound(base), planWorkRound({ ...base }));
  const forward = planWorkRound(inputWithWorkerLimit(1, base));
  const reverse = planWorkRound(inputWithWorkerLimit(1, {
    ...base,
    candidates: [...base.candidates].reverse(),
    queued: [...base.queued].reverse(),
    ledger: [...base.ledger].reverse(),
  }));
  assert.deepEqual(reverse, forward);
  assert.deepEqual(base.candidates.map(({ id }) => id), ['impl']);
  assert.deepEqual(base.queued.map(({ id }) => id), ['review']);
  assert.deepEqual(base.ledger.map(({ id }) => id), ['review']);
});

test('rejects explicitly undefined, null, and invalid shared worker limits', () => {
  for (const workerLimit of [undefined, null, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, '1']) {
    assert.throws(() => planWorkRound(inputWithWorkerLimit(workerLimit)), /workerLimit/);
  }
});

test('reads an inherited class worker limit once and applies it to the round', () => {
  class GetterRoundInput implements RoundInput {
    readonly capacity = { ...CAPACITY, implement: 2, review: 2 };
    readonly candidates = [candidate('impl')];
    readonly ledger = [
      ledgerWork('running', 'running', 'implement'),
      ledgerWork('review', 'waiting-pr', 'review'),
    ];
    readonly queued = [{ id: 'review', stage: 'review' as const, priority: 1, queuedAt: 1 }];

    get workerLimit(): number {
      return 1;
    }
  }

  const result = planWorkRound(new GetterRoundInput());
  assert.equal(result.free.implement, 0);
  assert.equal(result.free.review, 0);
  assert.deepEqual(stages(result.stages), [['review', 'review', 'wait']]);
});

test('captures a getter-backed worker limit once for shared allocation', () => {
  let reads = 0;
  const round = {
    ...input({
      candidates: [candidate('impl', 2, 1)],
      queued: [{ id: 'review', stage: 'review' as const, priority: 1, queuedAt: 1 }],
      ledger: [ledgerWork('review', 'waiting-pr', 'review')],
    }),
    get workerLimit(): number {
      reads += 1;
      return reads === 1 ? 1 : 2;
    },
  } satisfies RoundInput;

  const result = planWorkRound(round);
  assert.equal(reads, 1);
  assert.deepEqual(ready(result.ready), [['impl', 'no-slot']]);
  assert.deepEqual(stages(result.stages), [['review', 'review', 'start']]);
});

test('uses non-enumerable implementation priority in shared worker arbitration', () => {
  const impl = { ...candidate('impl', 2, 1) };
  Object.defineProperty(impl, 'priority', { value: 2, enumerable: false });
  const result = planWorkRound(inputWithWorkerLimit(1, {
    candidates: [impl],
    queued: [{ id: 'review', stage: 'review', priority: 1, queuedAt: 1 }],
    ledger: [ledgerWork('review', 'waiting-pr', 'review')],
  }));

  assert.deepEqual(ready(result.ready), [['impl', 'no-slot']]);
  assert.deepEqual(stages(result.stages), [['review', 'review', 'start']]);
});

test('uses non-enumerable queuedAt to break equal priority across worker kinds', () => {
  const impl = { ...candidate('impl', 1, 1) };
  Object.defineProperty(impl, 'queuedAt', { value: 0, enumerable: false });
  const result = planWorkRound(inputWithWorkerLimit(1, {
    candidates: [impl],
    queued: [{ id: 'review', stage: 'review', priority: 1, queuedAt: 1 }],
    ledger: [ledgerWork('review', 'waiting-pr', 'review')],
  }));

  assert.deepEqual(ready(result.ready), [['impl', 'ready']]);
  assert.deepEqual(stages(result.stages), [['review', 'review', 'wait']]);
});

test('preserves non-enumerable rank fields on queued reviews', () => {
  const review = { id: 'review', stage: 'review' as const, priority: 2, queuedAt: 1 };
  Object.defineProperty(review, 'priority', { value: 1, enumerable: false });
  const result = planWorkRound(inputWithWorkerLimit(1, {
    candidates: [candidate('impl', 2, 1)],
    queued: [review],
    ledger: [ledgerWork('review', 'waiting-pr', 'review')],
  }));

  assert.deepEqual(ready(result.ready), [['impl', 'no-slot']]);
  assert.deepEqual(stages(result.stages), [['review', 'review', 'start']]);
});
