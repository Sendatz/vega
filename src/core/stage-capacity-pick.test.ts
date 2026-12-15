import assert from 'node:assert/strict';
import test from 'node:test';
import {
  freeStageSlots, pickStageStarts, type StageCandidate, type StageDecision, type StageOccupant, type StageSlots, type WorkStageSlot,
} from './stage-capacity.js';

const CAPACITY: StageSlots = Object.freeze({ design: 1, implement: 3, 'full-check': 1, review: 2, land: 1 });
const NONE: StageSlots = Object.freeze({ design: 0, implement: 0, 'full-check': 0, review: 0, land: 0 });

const wants = (id: string, stage: WorkStageSlot, priority = 1, queuedAt = 1000): StageCandidate =>
  Object.freeze({ id, stage, priority, queuedAt });

const started = (decisions: readonly StageDecision[]) => decisions.filter((d) => d.decision === 'start').map((d) => d.id);

test('P1 three implementation slots start the first three of seven equal candidates', () => {
  const seven = ['t1', 't2', 't3', 't4', 't5', 't6', 't7'].map((id, index) => wants(id, 'implement', 1, 1000 + index));
  const decisions = pickStageStarts(CAPACITY, seven);
  assert.deepStrictEqual(decisions, seven.map(({ id }, index) => ({ id, stage: 'implement', decision: index < 3 ? 'start' : 'wait' })));
});

const rows: readonly (readonly [string, StageSlots, readonly StageCandidate[], readonly string[]])[] = [
  ['P2 a smaller priority number starts first', { ...NONE, implement: 1 }, [wants('a', 'implement', 2), wants('b', 'implement', 1)], ['b']],
  ['P3 with equal priority the longer wait starts first', { ...NONE, implement: 1 },
    [wants('a', 'implement', 1, 2000), wants('b', 'implement', 1, 1000)], ['b']],
  ['P4 with equal priority and wait the input order decides', { ...NONE, implement: 1 },
    [wants('b', 'implement', 1, 1000), wants('a', 'implement', 1, 1000)], ['b']],
  ['P5 priority beats waiting time', { ...NONE, implement: 1 },
    [wants('old', 'implement', 2, 10), wants('urgent', 'implement', 1, 9000)], ['urgent']],
  ['P6 no free slot starts nothing', NONE, [wants('a', 'implement'), wants('b', 'review')], []],
  ['P7 a negative free count starts nothing', { ...NONE, implement: -1 }, [wants('a', 'implement')], []],
  ['P8 stages are filled separately', { ...NONE, implement: 3, 'full-check': 1 },
    [wants('c1', 'full-check'), wants('c2', 'full-check'), wants('c3', 'full-check'), wants('t4', 'implement'), wants('t5', 'implement')],
    ['c1', 't4', 't5']],
  ['P9 a repeated id is judged on its own', { ...NONE, review: 2 }, [wants('r1', 'review'), wants('r1', 'review')], ['r1', 'r1']],
  ['P10 a candidate for a full stage waits while another stage starts', { ...NONE, land: 0, review: 1 },
    [wants('l1', 'land'), wants('r1', 'review')], ['r1']],
];

for (const [name, free, candidates, expected] of rows) {
  test(name, () => assert.deepStrictEqual(started(pickStageStarts(free, Object.freeze([...candidates]))), expected));
}

test('P11 every candidate gets a decision, in input order, not sorted', () => {
  const decisions = pickStageStarts({ ...NONE, implement: 1 }, [wants('z', 'implement', 3), wants('a', 'implement', 1), wants('m', 'review')]);
  assert.deepStrictEqual(decisions, [
    { id: 'z', stage: 'implement', decision: 'wait' },
    { id: 'a', stage: 'implement', decision: 'start' },
    { id: 'm', stage: 'review', decision: 'wait' },
  ]);
});

test('P12 the candidate list is not reordered in place', () => {
  const candidates = Object.freeze([wants('late', 'implement', 1, 3000), wants('early', 'implement', 1, 1000)]);
  pickStageStarts({ ...NONE, implement: 1 }, candidates);
  assert.deepStrictEqual(candidates.map(({ id }) => id), ['late', 'early']);
});

test('P13 seven independent tasks with one check slot: implementation keeps going, never two full checks at once', () => {
  const capacity = CAPACITY;
  const waitingPrs: readonly StageOccupant[] = ['p405', 'p406', 'p407'].map((id) => ({ id, stage: 'implement', state: 'waiting-pr' }));
  const rounds: { readonly occupants: readonly StageOccupant[]; readonly candidates: readonly StageCandidate[] }[] = [
    { occupants: waitingPrs, candidates: ['t1', 't2', 't3', 't4', 't5', 't6', 't7'].map((id, i) => wants(id, 'implement', 1, i)) },
    {
      occupants: waitingPrs,
      candidates: [
        wants('t1', 'full-check', 1, 10), wants('t2', 'full-check', 1, 11), wants('t3', 'full-check', 1, 12),
        wants('t4', 'implement', 1, 3), wants('t5', 'implement', 1, 4), wants('t6', 'implement', 1, 5), wants('t7', 'implement', 1, 6),
      ],
    },
    {
      occupants: [...waitingPrs, { id: 't1', stage: 'full-check', state: 'running' },
        { id: 't4', stage: 'implement', state: 'running' }, { id: 't5', stage: 'implement', state: 'running' }],
      candidates: [wants('t2', 'full-check', 1, 11), wants('t3', 'full-check', 1, 12), wants('t7', 'implement', 1, 6)],
    },
  ];
  const starts = rounds.map(({ occupants, candidates }) => pickStageStarts(freeStageSlots(capacity, occupants), candidates));
  assert.deepStrictEqual(starts.map(started), [['t1', 't2', 't3'], ['t1', 't4', 't5', 't6'], ['t7']]);
  const checksStarted = starts.map((round) => round.filter((d) => d.stage === 'full-check' && d.decision === 'start').length);
  assert.deepStrictEqual(checksStarted, [0, 1, 0]);
});
