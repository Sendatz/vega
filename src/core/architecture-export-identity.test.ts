import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bindExport,
  hasCompetingBindings,
  type ExplicitBinding,
  type ImportSource,
} from './architecture-export-identity.js';

function factsFor(imports: Array<[string, ImportSource]> = []) {
  return { bindings: new Map<string, ExplicitBinding[]>(), imports: new Map(imports) };
}

function competes(bound: readonly ExplicitBinding[], imports: Array<[string, ImportSource]> = []): boolean {
  const facts = factsFor(imports);
  for (const binding of bound) bindExport(facts, 'name', binding);
  return hasCompetingBindings(facts, 'name');
}

test('an export with no binding or one repeated local is not competing', () => {
  assert.equal(hasCompetingBindings(factsFor(), 'name'), false);
  assert.equal(competes(['value', 'value']), false);
});

test('distinct local names compete', () => {
  assert.equal(competes(['first', 'second']), true);
});

test('a reference follows an import populated after it was bound', () => {
  const facts = factsFor();
  bindExport(facts, 'name', { reference: 'alias' });
  bindExport(facts, 'name', { target: 'src/a.ts', imported: 'value' });
  assert.equal(hasCompetingBindings(facts, 'name'), true);
  facts.imports.set('alias', { target: 'src/a.ts', imported: 'value' });
  assert.equal(hasCompetingBindings(facts, 'name'), false);
});

test('a reference without an import is the local name', () => {
  assert.equal(competes([{ reference: 'value' }, 'value']), false);
  assert.equal(competes([{ reference: 'value' }, 'other']), true);
});

test('equal resolved aliases match and distinct targets or imported names compete', () => {
  const source: ImportSource = { target: 'src/a.ts', imported: 'value' };
  const imports: Array<[string, ImportSource]> = [['first', source], ['second', { ...source }]];
  assert.equal(competes([{ reference: 'first' }, { reference: 'second' }], imports), false);
  assert.equal(competes([source, { target: 'src/b.ts', imported: 'value' }]), true);
  assert.equal(competes([source, { target: 'src/a.ts', imported: 'other' }]), true);
});

test('unresolved, resolved and local bindings never collide on equal strings', () => {
  const resolved: ImportSource = { target: './a', imported: 'value' };
  const unresolved: ExplicitBinding = { specifier: './a', imported: 'value' };
  assert.equal(competes([unresolved, { ...unresolved }]), false);
  assert.equal(competes([resolved, unresolved]), true);
  assert.equal(competes([resolved, JSON.stringify(['resolved', './a', 'value'])]), true);
  assert.equal(competes([unresolved, JSON.stringify(['unresolved', './a', 'value'])]), true);
});

test('punctuation and delimiter-like names stay distinct', () => {
  const pairs: ReadonlyArray<readonly [ImportSource, ImportSource]> = [
    [{ target: 'a#b', imported: 'c' }, { target: 'a', imported: 'b#c' }],
    [{ target: 'a:b', imported: 'c' }, { target: 'a', imported: 'b:c' }],
    [{ target: 'a","b', imported: 'c' }, { target: 'a', imported: 'b","c' }],
  ];
  for (const [left, right] of pairs) {
    assert.equal(competes([left, right]), true);
    assert.equal(competes([left, { ...left }]), false);
  }
  assert.equal(competes(['a,b', 'a","b']), true);
});

test('unrelated exports are isolated', () => {
  const facts = factsFor();
  bindExport(facts, 'first', 'a');
  bindExport(facts, 'second', 'b');
  assert.equal(hasCompetingBindings(facts, 'first'), false);
  assert.equal(hasCompetingBindings(facts, 'second'), false);
  bindExport(facts, 'second', 'c');
  assert.equal(hasCompetingBindings(facts, 'first'), false);
  assert.equal(hasCompetingBindings(facts, 'second'), true);
});
