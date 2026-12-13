import assert from 'node:assert/strict';
import test from 'node:test';
import { ratchetFindings, type ArchitectureFinding } from './architecture-ratchet.js';

function finding(overrides: Partial<ArchitectureFinding> = {}): ArchitectureFinding {
  return Object.freeze({
    ruleId: 'architecture/forbidden-edge',
    file: 'src/a.ts',
    line: 1,
    column: 1,
    message: 'a may not import b',
    fixHint: 'remove the import',
    introduced: false,
    ...overrides,
  });
}

function introducedFlags(head: readonly ArchitectureFinding[], base: readonly ArchitectureFinding[]): boolean[] {
  return ratchetFindings(head, base).map((entry) => entry.introduced);
}

test('ratchetFindings handles empty head and base', () => {
  assert.deepEqual(ratchetFindings([], []), []);
  assert.deepEqual(ratchetFindings([], [finding()]), []);
  assert.deepEqual(introducedFlags([finding(), finding()], []), [true, true]);
});

test('ratchetFindings reports nothing for removed findings', () => {
  const kept = finding();
  const removed = finding({ file: 'src/removed.ts' });
  assert.deepEqual(ratchetFindings([kept], [removed, kept]), [kept]);
});

test('ratchetFindings treats moved lines and a changed hint as the same finding with head locations', () => {
  const moved = finding({ line: 40, column: 7, fixHint: 'use the public entry point' });
  assert.deepEqual(ratchetFindings([moved], [finding()]), [moved]);
});

test('ratchetFindings introduces a finding whose file, rule or message changed', () => {
  const head = [
    finding({ file: 'src/other.ts' }),
    finding({ ruleId: 'architecture/retired-import' }),
    finding({ message: 'a may not import c' }),
  ];
  assert.deepEqual(introducedFlags(head, [finding(), finding(), finding()]), [true, true, true]);
});

test('ratchetFindings introduces only the excess of interleaved repeated keys, in head order', () => {
  const other = { file: 'src/b.ts' };
  const head = [
    finding({ line: 10 }),
    finding({ ...other, line: 20 }),
    finding({ line: 30 }),
    finding({ ...other, line: 40 }),
    finding({ line: 50 }),
  ];
  const base = [finding(other), finding(), finding(other), finding()];
  assert.deepEqual(ratchetFindings(head, base), [
    finding({ line: 10 }),
    finding({ ...other, line: 20 }),
    finding({ line: 30 }),
    finding({ ...other, line: 40 }),
    finding({ line: 50, introduced: true }),
  ]);
});

test('ratchetFindings resets stale incoming introduced flags', () => {
  const head = [finding({ introduced: true }), finding({ file: 'src/new.ts', introduced: false })];
  assert.deepEqual(introducedFlags(head, [finding({ introduced: true })]), [false, true]);
});

test('ratchetFindings leaves frozen inputs untouched and repeats identically', () => {
  const head = Object.freeze([finding({ introduced: true }), finding(), finding({ file: 'src/new.ts' })]);
  const base = Object.freeze([finding()]);
  const headBefore = structuredClone(head);
  const baseBefore = structuredClone(base);
  const first = ratchetFindings(head, base);
  assert.deepEqual(first.map((entry) => entry.introduced), [false, true, true]);
  assert.deepEqual(ratchetFindings(head, base), first);
  assert.deepEqual(head, headBefore);
  assert.deepEqual(base, baseBefore);
});
