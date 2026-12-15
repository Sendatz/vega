import assert from 'node:assert/strict';
import test from 'node:test';
import { freeStageSlots, type StageOccupant, type StageSlots, type WorkStageSlot } from './stage-capacity.js';

const CAPACITY: StageSlots = Object.freeze({ design: 1, implement: 3, 'full-check': 1, review: 2, land: 1 });

const at = (id: string, stage: WorkStageSlot, state: StageOccupant['state'] = 'running'): StageOccupant =>
  Object.freeze({ id, stage, state });

const rows: readonly (readonly [string, StageSlots, readonly StageOccupant[], StageSlots])[] = [
  ['S1 nothing running leaves every slot free', CAPACITY, [], CAPACITY],
  ['S2 two implementations running leave one implementation slot', CAPACITY, [at('t1', 'implement'), at('t2', 'implement')],
    { ...CAPACITY, implement: 1 }],
  ['S3 PRs waiting after implementation take no implementation slot', CAPACITY,
    [at('p405', 'implement', 'waiting-pr'), at('p406', 'implement', 'waiting-pr'), at('p407', 'implement', 'waiting-pr')], CAPACITY],
  ['S4 more running than capacity gives 0, not a negative number', CAPACITY,
    [at('t1', 'implement'), at('t2', 'implement'), at('t3', 'implement'), at('t4', 'implement')], { ...CAPACITY, implement: 0 }],
  ['S5 one full check running fills the only check slot and nothing else', CAPACITY, [at('t1', 'full-check')],
    { ...CAPACITY, 'full-check': 0 }],
  ['S6 a review counts only against review', CAPACITY, [at('t1', 'review')], { ...CAPACITY, review: 1 }],
  ['S7 a repeated id is counted each time', CAPACITY, [at('t1', 'implement'), at('t1', 'implement')], { ...CAPACITY, implement: 1 }],
  ['S8 a stage with capacity 0 has 0 free', { ...CAPACITY, land: 0 }, [], { ...CAPACITY, land: 0 }],
  ['S9 a negative capacity gives 0 free', { ...CAPACITY, design: -1 }, [], { ...CAPACITY, design: 0 }],
  ['S10 running and waiting entries in one stage: only running counts', CAPACITY,
    [at('t1', 'implement'), at('p405', 'implement', 'waiting-pr'), at('p406', 'implement', 'waiting-pr')], { ...CAPACITY, implement: 2 }],
  ['S11 every stage is counted separately', CAPACITY,
    [at('d1', 'design'), at('t1', 'implement'), at('c1', 'full-check'), at('r1', 'review'), at('l1', 'land')],
    { design: 0, implement: 2, 'full-check': 0, review: 1, land: 0 }],
];

for (const [name, capacity, occupants, expected] of rows) {
  test(name, () => assert.deepStrictEqual(freeStageSlots(capacity, Object.freeze([...occupants])), expected));
}

test('S12 the result always has exactly the five stages in a fixed order', () => {
  const shuffled = { land: 1, review: 2, 'full-check': 1, implement: 3, design: 1, ci: 9 } as StageSlots;
  assert.deepStrictEqual(Object.keys(freeStageSlots(shuffled, [])), ['design', 'implement', 'full-check', 'review', 'land']);
});

test('S13 the result is a new object and the capacity is not changed', () => {
  const result = freeStageSlots(CAPACITY, [at('t1', 'implement')]);
  assert.notEqual(result, CAPACITY);
  assert.equal(CAPACITY.implement, 3);
});
