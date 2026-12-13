import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveExportChain } from './architecture-export-chain.js';
import type { ImportSource } from './architecture-export-identity.js';

function file(exports: Array<[string, ImportSource?]> = [], stars: string[] = []) {
  return { exports: new Map(exports.map(([name, from]) => [name, from === undefined ? {} : { from }])), stars };
}

function from(target: string, imported: string): ImportSource {
  return { target, imported };
}

test('aliased re-exports yield every file and name in order', () => {
  const facts = new Map([
    ['a', file([['public', from('b', 'middle')]])],
    ['b', file([['middle', from('c', 'origin')]])],
    ['c', file([['origin']])],
  ]);

  assert.deepEqual(resolveExportChain(facts, 'a', 'public'), [
    { file: 'a', name: 'public' },
    { file: 'b', name: 'middle' },
    { file: 'c', name: 'origin' },
  ]);
});

test('local and explicitly re-exported defaults resolve', () => {
  const facts = new Map([
    ['a', file([['default', from('b', 'default')]])],
    ['b', file([['default']])],
  ]);

  assert.deepEqual(resolveExportChain(facts, 'b', 'default'), [{ file: 'b', name: 'default' }]);
  assert.deepEqual(resolveExportChain(facts, 'a', 'default'), [
    { file: 'a', name: 'default' },
    { file: 'b', name: 'default' },
  ]);
});

test('an explicit export takes precedence over a star even when its target is broken', () => {
  const facts = new Map([
    ['local', file([['value']], ['other'])],
    ['forwarded', file([['value', from('target', 'renamed')]], ['other'])],
    ['broken', file([['value', from('target', 'absent')]], ['other'])],
    ['target', file([['renamed']])],
    ['other', file([['value']])],
  ]);

  assert.deepEqual(resolveExportChain(facts, 'local', 'value'), [{ file: 'local', name: 'value' }]);
  assert.deepEqual(resolveExportChain(facts, 'forwarded', 'value'), [
    { file: 'forwarded', name: 'value' },
    { file: 'target', name: 'renamed' },
  ]);
  assert.equal(resolveExportChain(facts, 'broken', 'value'), undefined);
});

test('a missing file or export does not resolve', () => {
  const facts = new Map([['a', file([['value', from('gone', 'value')]], [])]]);

  assert.equal(resolveExportChain(facts, 'gone', 'value'), undefined);
  assert.equal(resolveExportChain(facts, 'a', 'value'), undefined);
  assert.equal(resolveExportChain(facts, 'a', 'absent'), undefined);
});

test('a star forwards named exports but not the default', () => {
  const facts = new Map([
    ['a', file([], ['b'])],
    ['b', file([['default'], ['value']])],
  ]);

  assert.equal(resolveExportChain(facts, 'a', 'default'), undefined);
  assert.deepEqual(resolveExportChain(facts, 'a', 'value'), [
    { file: 'a', name: 'value' },
    { file: 'b', name: 'value' },
  ]);
});

test('a cycle with no origin does not resolve', () => {
  const facts = new Map([
    ['a', file([['value', from('b', 'value')]])],
    ['b', file([['value', from('a', 'value')]])],
    ['c', file([], ['d'])],
    ['d', file([], ['c'])],
  ]);

  assert.equal(resolveExportChain(facts, 'a', 'value'), undefined);
  assert.equal(resolveExportChain(facts, 'c', 'value'), undefined);
});

test('a later valid star resolves after a cycle', () => {
  const facts = new Map([
    ['a', file([], ['b', 'c'])],
    ['b', file([], ['a'])],
    ['c', file([['value']])],
  ]);

  assert.deepEqual(resolveExportChain(facts, 'a', 'value'), [
    { file: 'a', name: 'value' },
    { file: 'c', name: 'value' },
  ]);
});

test('the first star in order that resolves wins', () => {
  const facts = new Map([
    ['a', file([], ['empty', 'first', 'second'])],
    ['empty', file()],
    ['first', file([['value']])],
    ['second', file([['value']])],
  ]);

  assert.deepEqual(resolveExportChain(facts, 'a', 'value'), [
    { file: 'a', name: 'value' },
    { file: 'first', name: 'value' },
  ]);
});

test('the same file can be visited again under a different name', () => {
  const facts = new Map([['a', file([['public', from('a', 'internal')], ['internal']])]]);

  assert.deepEqual(resolveExportChain(facts, 'a', 'public'), [
    { file: 'a', name: 'public' },
    { file: 'a', name: 'internal' },
  ]);
});

test('each call starts with a fresh visited set', () => {
  const facts = new Map([
    ['a', file([['value', from('b', 'value')]])],
    ['b', file([['value']])],
  ]);
  const expected = [
    { file: 'a', name: 'value' },
    { file: 'b', name: 'value' },
  ];

  assert.deepEqual(resolveExportChain(facts, 'a', 'value'), expected);
  assert.deepEqual(resolveExportChain(facts, 'a', 'value'), expected);
});
