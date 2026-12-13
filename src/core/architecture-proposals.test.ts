import assert from 'node:assert/strict';
import test from 'node:test';
import { collectSnapshotFacts, type FileFacts } from './architecture-facts.js';
import { collectArchitectureProposals } from './architecture-proposals.js';

const body = 'const a = input + 1; const b = a * 2; const c = b - 3; const d = c / 4; const e = d + a + b + c; return e + d + c + b + a;';

function mixedFacts(): ReadonlyMap<string, FileFacts> {
  return collectSnapshotFacts(new Map([
    ['src/a-state.ts', 'interface Request { isLoading: boolean; isLoaded: boolean }'],
    ['src/b-state.ts', '\ninterface Response { isLoading: boolean; isLoaded: boolean }'],
    ['src/c.ts', `function first(input: number) { ${body} }`],
    ['src/d.ts', `function second(input: number) { ${body} }`],
    ['src/z.ts', 'export const unused = 1;'],
  ]));
}

function summary(facts: ReadonlyMap<string, FileFacts>) {
  return collectArchitectureProposals(facts).map(({ kind, file, line, column }) => ({ kind, file, line, column }));
}

test('an empty snapshot and a snapshot with nothing to report give no proposals', () => {
  assert.deepEqual(collectArchitectureProposals(new Map()), []);
  assert.deepEqual(collectArchitectureProposals(collectSnapshotFacts(new Map([['src/a.ts', 'const local = 1;']]))), []);
});

test('proposals are grouped as unreferenced exports, duplicate functions, then state candidates', () => {
  assert.deepEqual(summary(mixedFacts()), [
    { kind: 'unreferenced-export', file: 'src/z.ts', line: 1, column: 14 },
    { kind: 'duplicate-function', file: 'src/c.ts', line: 1, column: 1 },
    { kind: 'invalid-state-candidate', file: 'src/a-state.ts', line: 1, column: 1 },
    { kind: 'invalid-state-candidate', file: 'src/b-state.ts', line: 2, column: 1 },
  ]);
});

test('state candidates follow the order of the given files without sorting', () => {
  const reversed = new Map([...mixedFacts()].reverse());

  assert.deepEqual(summary(reversed).filter(({ kind }) => kind === 'invalid-state-candidate').map(({ file }) => file), [
    'src/b-state.ts', 'src/a-state.ts',
  ]);
});

test('collecting proposals leaves the facts unchanged', () => {
  const facts = mixedFacts();
  const before = structuredClone(facts);

  collectArchitectureProposals(facts);

  assert.deepEqual(facts, before);
});

test('each call returns its own list', () => {
  const facts = mixedFacts();
  const first = collectArchitectureProposals(facts);
  const expected = structuredClone(first);

  first.length = 0;
  collectArchitectureProposals(new Map());

  assert.deepEqual(collectArchitectureProposals(facts), expected);
});
