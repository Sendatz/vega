import assert from 'node:assert/strict';
import { test } from 'node:test';
import { duplicateFunctionProposals } from './architecture-duplicates.js';
import type { FunctionShape } from './architecture-function-shape.js';

type Facts = Parameters<typeof duplicateFunctionProposals>[0];

function shape(file: string, name: string, line: number, hash: string): FunctionShape {
  return { file, name, line, column: line + 1, hash };
}

function factsOf(...shapes: readonly FunctionShape[]): Facts {
  const facts = new Map<string, { functions: FunctionShape[] }>();
  for (const entry of shapes) {
    const file = facts.get(entry.file) ?? { functions: [] };
    file.functions.push(entry);
    facts.set(entry.file, file);
  }
  return facts;
}

const suggestion = 'Extract one shared function in the module that owns the behavior and call it from each location.';

test('no files or no functions yield no proposals', () => {
  assert.deepEqual(duplicateFunctionProposals(new Map()), []);
  assert.deepEqual(duplicateFunctionProposals(new Map([['src/a.ts', { functions: [] }]])), []);
});

test('a shape that appears once is not a duplicate', () => {
  assert.deepEqual(duplicateFunctionProposals(factsOf(shape('src/a.ts', 'one', 1, 'x'), shape('src/b.ts', 'two', 2, 'y'))), []);
});

test('a repeated hash across files is reported at the first location with every location listed', () => {
  const facts = factsOf(shape('src/a.ts', 'first', 3, 'x'), shape('src/b.ts', 'second', 5, 'x'), shape('src/c.ts', 'third', 7, 'x'));
  assert.deepEqual(duplicateFunctionProposals(facts), [{
    kind: 'duplicate-function',
    file: 'src/a.ts',
    line: 3,
    column: 4,
    message: 'Function "first" has the same body shape as 2 other function(s).',
    suggestion,
    relatedLocations: ['src/a.ts:3 first', 'src/b.ts:5 second', 'src/c.ts:7 third'],
  }]);
});

test('a repeated hash within one file is a duplicate', () => {
  const [proposal, ...rest] = duplicateFunctionProposals(factsOf(shape('src/a.ts', 'one', 1, 'x'), shape('src/a.ts', 'two', 9, 'x')));
  assert.equal(rest.length, 0);
  assert.equal(proposal?.message, 'Function "one" has the same body shape as 1 other function(s).');
  assert.deepEqual(proposal?.relatedLocations, ['src/a.ts:1 one', 'src/a.ts:9 two']);
});

test('groups follow the order their hash was first encountered', () => {
  const facts = factsOf(
    shape('src/a.ts', 'late', 1, 'z'),
    shape('src/a.ts', 'early', 2, 'a'),
    shape('src/b.ts', 'earlyCopy', 3, 'a'),
    shape('src/c.ts', 'lateCopy', 4, 'z'),
  );
  assert.deepEqual(duplicateFunctionProposals(facts).map((proposal) => proposal.relatedLocations), [
    ['src/a.ts:1 late', 'src/c.ts:4 lateCopy'],
    ['src/a.ts:2 early', 'src/b.ts:3 earlyCopy'],
  ]);
});

test('test files take no part in duplicate groups', () => {
  for (const file of ['src/a.test.ts', 'src/a.spec.tsx', '__tests__/a.ts', 'src/__tests__/deep/a.ts']) {
    const facts = factsOf(shape('src/a.ts', 'real', 1, 'x'), shape(file, 'copy', 2, 'x'), shape(file, 'again', 3, 'x'));
    assert.deepEqual(duplicateFunctionProposals(facts), [], file);
  }
});

test('filenames that only resemble test files are kept', () => {
  for (const file of ['src/test.ts', 'src/a-test.ts', 'src/a.tests.ts', 'src/a.test/b.ts', 'src/my__tests__/a.ts', 'src/__tests__.ts']) {
    const [proposal] = duplicateFunctionProposals(factsOf(shape('src/a.ts', 'real', 1, 'x'), shape(file, 'copy', 2, 'x')));
    assert.deepEqual(proposal?.relatedLocations, ['src/a.ts:1 real', `${file}:2 copy`], file);
  }
});

test('a large identical group counts every member and leaves the input unchanged', () => {
  const shapes = Array.from({ length: 5000 }, (_, index) => Object.freeze(shape('src/a.ts', `f${index}`, index + 1, 'x')));
  const functions = Object.freeze(shapes);
  const [proposal, ...rest] = duplicateFunctionProposals(new Map([['src/a.ts', { functions }]]));
  assert.equal(rest.length, 0);
  assert.equal(proposal?.message, 'Function "f0" has the same body shape as 4999 other function(s).');
  assert.equal(proposal?.relatedLocations?.length, 5000);
  assert.equal(functions.length, 5000);
});
