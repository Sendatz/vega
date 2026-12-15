import assert from 'node:assert/strict';
import test from 'node:test';
import { selectReadyWork, type LedgerWork, type ReadyCandidate, type ReadyDecision } from './ready-work.js';

const candidate = (id: string, ownedPaths: readonly string[], extra: Partial<ReadyCandidate> = {}): ReadyCandidate =>
  Object.freeze({ id, dependsOn: [], ownedPaths: Object.freeze([...ownedPaths]), approved: true, ...extra });
const work = (id: string, state: LedgerWork['state'], ownedPaths: readonly string[]): LedgerWork =>
  Object.freeze({ id, state, ownedPaths: Object.freeze([...ownedPaths]) });
const decide = (pairs: readonly (readonly [string, ReadyDecision['reason']])[]): ReadyDecision[] =>
  pairs.map(([id, reason]) => ({ id, reason }));
const select = (candidates: readonly ReadyCandidate[], ledger: readonly LedgerWork[], capacity: number): readonly ReadyDecision[] =>
  selectReadyWork(Object.freeze([...candidates]), Object.freeze([...ledger]), capacity);

const waitingPrs = [work('p405', 'waiting-pr', ['src/a.ts']), work('p406', 'waiting-pr', ['src/b.ts']), work('p407', 'waiting-pr', ['src/c.ts'])];

test('Q1 with only waiting PRs, one independent candidate is offered', () => {
  assert.deepEqual(select([candidate('next', ['src/d.ts'])], waitingPrs, 1), decide([['next', 'ready']]));
});

test('Q2 a running task uses the only slot', () => {
  assert.deepEqual(select([candidate('next', ['src/d.ts'])], [work('run', 'running', ['src/a.ts'])], 1), decide([['next', 'no-slot']]));
});

test('Q3 two independent candidates and one slot', () => {
  assert.deepEqual(select([candidate('one', ['src/d.ts']), candidate('two', ['src/e.ts'])], [], 1),
    decide([['one', 'ready'], ['two', 'no-slot']]));
});

test('Q4 a later candidate overlapping an offered one is path-busy', () => {
  assert.deepEqual(select([candidate('one', ['src/d.ts']), candidate('two', ['src/d.ts'])], [], 2),
    decide([['one', 'ready'], ['two', 'path-busy']]));
});

test('Q5 a candidate without a slot does not reserve its paths', () => {
  assert.deepEqual(select([candidate('one', ['src/d.ts']), candidate('two', ['src/e.ts']), candidate('three', ['src/e.ts'])], [], 1),
    decide([['one', 'ready'], ['two', 'no-slot'], ['three', 'no-slot']]));
});

test('Q6 path-busy is reported before no-slot', () => {
  assert.deepEqual(select([candidate('next', ['src/a.ts'])], [work('run', 'running', ['src/a.ts'])], 0), decide([['next', 'path-busy']]));
});

test('Q7 a blocker is reported before path-busy', () => {
  assert.deepEqual(select([candidate('next', ['src/a.ts'], { approved: false })], [work('run', 'running', ['src/a.ts'])], 2),
    decide([['next', 'unapproved']]));
});

test('Q8 a repeated candidate id is a duplicate after the first', () => {
  assert.deepEqual(select([candidate('one', ['src/d.ts']), candidate('one', ['src/e.ts'])], [], 2),
    decide([['one', 'ready'], ['one', 'duplicate']]));
});

test('Q9 held work keeps its paths', () => {
  assert.deepEqual(select([candidate('next', ['src/a.ts'])], [work('hold', 'held', ['src/a.ts'])], 1), decide([['next', 'path-busy']]));
});

test('Q10 done work releases its paths', () => {
  assert.deepEqual(select([candidate('next', ['src/a.ts'])], [work('old', 'done', ['src/a.ts'])], 1), decide([['next', 'ready']]));
});

test('Q11 a waiting PR keeps its paths', () => {
  assert.deepEqual(select([candidate('next', ['src/a.ts'])], waitingPrs, 3), decide([['next', 'path-busy']]));
});

test('Q12 a directory owned by running work covers a file', () => {
  assert.deepEqual(select([candidate('next', ['src/core/x.ts'])], [work('run', 'running', ['src/core'])], 2), decide([['next', 'path-busy']]));
});

test('Q13 paths that differ only in case overlap', () => {
  assert.deepEqual(select([candidate('next', ['SRC/A.ts'])], [work('run', 'running', ['src/a.ts'])], 2), decide([['next', 'path-busy']]));
});

test('Q14 a candidate without paths waits for any open work', () => {
  assert.deepEqual(select([candidate('next', [])], [work('pr', 'waiting-pr', ['src/a.ts'])], 2), decide([['next', 'path-busy']]));
});

test('Q15 a candidate without paths is offered when nothing is open', () => {
  assert.deepEqual(select([candidate('next', []), candidate('two', ['src/b.ts'])], [work('old', 'done', ['src/a.ts'])], 2),
    decide([['next', 'ready'], ['two', 'path-busy']]));
});

test('Q16 every candidate is reported in input order', () => {
  assert.deepEqual(select([candidate('z', ['src/z.ts'], { dependsOn: ['nowhere'] }), candidate('a', ['src/a.ts'])], [], 2),
    decide([['z', 'unknown-dependency'], ['a', 'ready']]));
});

test('Q17 a candidate that depends on an offered candidate still waits', () => {
  assert.deepEqual(select([candidate('one', ['src/d.ts']), candidate('two', ['src/e.ts'], { dependsOn: ['one'] })], [], 2),
    decide([['one', 'ready'], ['two', 'open-dependency']]));
});

test('Q18 only running work uses slots', () => {
  const ledger = [...waitingPrs, work('hold', 'held', ['src/h.ts']), work('run', 'running', ['src/r.ts'])];
  assert.deepEqual(select([candidate('one', ['src/d.ts']), candidate('two', ['src/e.ts'])], ledger, 2),
    decide([['one', 'ready'], ['two', 'no-slot']]));
});

test('Q19 more running work than slots leaves none', () => {
  const ledger = [work('r1', 'running', ['src/r1.ts']), work('r2', 'running', ['src/r2.ts'])];
  assert.deepEqual(select([candidate('one', ['src/d.ts'])], ledger, 1), decide([['one', 'no-slot']]));
});
