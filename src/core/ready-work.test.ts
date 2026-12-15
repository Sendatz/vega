import assert from 'node:assert/strict';
import test from 'node:test';
import { readyBlocker, type LedgerWork, type ReadyBlocker, type ReadyCandidate } from './ready-work.js';

const candidate = (dependsOn: readonly string[] = [], extra: Partial<ReadyCandidate> = {}): ReadyCandidate =>
  Object.freeze({ id: 'c1', dependsOn: Object.freeze([...dependsOn]), ownedPaths: ['src/c1.ts'], approved: true, ...extra });
const work = (id: string, state: LedgerWork['state']): LedgerWork => Object.freeze({ id, state, ownedPaths: [`src/${id}.ts`] });

const ledger: readonly LedgerWork[] = Object.freeze([
  work('run', 'running'), work('pr', 'waiting-pr'), work('hold', 'held'), work('done', 'done'),
]);
const others = Object.freeze(['c1', 'c2', 'c3']);

const rows: readonly (readonly [string, ReadyCandidate, readonly LedgerWork[], ReadyBlocker | undefined])[] = [
  ['B1 an approved candidate with no dependencies', candidate(), ledger, undefined],
  ['B2 already running in the ledger', candidate([], { id: 'run' }), ledger, 'registered'],
  ['B3 already done in the ledger', candidate([], { id: 'done' }), ledger, 'registered'],
  ['B4 registered is reported before unapproved', candidate([], { id: 'pr', approved: false }), ledger, 'registered'],
  ['B5 not approved', candidate([], { approved: false }), ledger, 'unapproved'],
  ['B6 unapproved is reported before an unknown dependency', candidate(['nowhere'], { approved: false }), ledger, 'unapproved'],
  ['B7 an unknown dependency', candidate(['nowhere']), ledger, 'unknown-dependency'],
  ['B8 an unknown dependency is reported before a held one, in any order', candidate(['hold', 'nowhere']), ledger, 'unknown-dependency'],
  ['B9 a held dependency', candidate(['hold']), ledger, 'held-dependency'],
  ['B10 a held dependency is reported before a running one, in any order', candidate(['run', 'hold']), ledger, 'held-dependency'],
  ['B11 a running dependency', candidate(['run']), ledger, 'open-dependency'],
  ['B12 a dependency waiting for its PR', candidate(['pr']), ledger, 'open-dependency'],
  ['B13 a dependency that is another unregistered candidate', candidate(['c2']), ledger, 'open-dependency'],
  ['B14 a done dependency', candidate(['done']), ledger, undefined],
  ['B15 a dependency id that differs only in case', candidate(['Done']), ledger, 'unknown-dependency'],
  ['B16 a dependency id with a leading space', candidate([' done']), ledger, 'unknown-dependency'],
  ['B17 a candidate below a candidate that waits on held work', candidate(['c2']), ledger, 'open-dependency'],
  ['B18 only PRs are waiting and the candidate is independent', candidate(),
    Object.freeze([work('pr', 'waiting-pr'), work('pr2', 'waiting-pr')]), undefined],
  ['B19 a candidate that depends on itself', candidate(['c1']), ledger, 'open-dependency'],
  ['B20 a repeated done dependency', candidate(['done', 'done']), ledger, undefined],
  ['B21 an empty ledger and a done-looking id', candidate(['done']), [], 'unknown-dependency'],
];

for (const [name, item, entries, expected] of rows) {
  test(name, () => assert.equal(readyBlocker(item, entries, others), expected));
}

test('B22 a ledger id that differs only in case is not the candidate', () => {
  assert.equal(readyBlocker(candidate([], { id: 'Run' }), ledger, others), undefined);
});

test('B23 a dependency with a leading space is not a known candidate', () => {
  assert.equal(readyBlocker(candidate([' c2']), ledger, others), 'unknown-dependency');
});

test('B24 a candidate id with a leading space does not name the dependency', () => {
  assert.equal(readyBlocker(candidate(['c4']), ledger, Object.freeze(['c1', ' c4'])), 'unknown-dependency');
});

test('B25 a dependency that differs only in case from a candidate id is unknown', () => {
  assert.equal(readyBlocker(candidate(['C2']), ledger, others), 'unknown-dependency');
});
