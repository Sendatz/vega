import assert from 'node:assert/strict';
import test from 'node:test';
import type { ImportBinding } from './architecture-bindings.js';
import type { Dependency } from './architecture-dependency.js';
import type { ExportEntry } from './architecture-export-record.js';
import type { ImportSource } from './architecture-export-identity.js';
import { referencedExports } from './architecture-references.js';

function file(exports: Array<[string, ImportSource?]> = [], stars: string[] = [], dependencies: Dependency[] = []) {
  const entries = exports.map(([name, from]): [string, ExportEntry] =>
    [name, { name, line: 1, column: 1, kind: 'local', ...(from === undefined ? {} : { from }) }]);
  return { exports: new Map(entries), stars, dependencies };
}

function from(target: string, imported: string): ImportSource {
  return { target, imported };
}

function binding(imported: string): ImportBinding {
  return {
    imported, local: imported, typeOnly: false, start: 0, end: 0, oldText: imported,
    importedSpan: [0, 0], line: 1, column: 1, editable: true,
  };
}

function dependency(target: string, imported: string[] = [], wholeFile = false): Dependency {
  return { file: 'user', specifier: target, target, line: 1, column: 1, bindings: imported.map(binding), wholeFile };
}

function references(facts: Array<[string, ReturnType<typeof file>]>) {
  return referencedExports(new Map(facts));
}

test('a multi-hop alias marks only the original file and name', () => {
  assert.deepEqual(references([
    ['user', file([], [], [dependency('a', ['public'])])],
    ['a', file([['public', from('b', 'middle')]])],
    ['b', file([['middle', from('c', 'origin')]])],
    ['c', file([['origin']])],
  ]), { names: new Set(['c\0origin']), files: new Set() });
});

test('duplicate references are recorded once', () => {
  assert.deepEqual(references([
    ['user', file([], [], [dependency('a', ['x', 'x']), dependency('a', ['x'])])],
    ['other', file([], [], [dependency('a', ['x'])])],
    ['a', file([['x']])],
  ]), { names: new Set(['a\0x']), files: new Set() });
});

test('a whole-file dependency without bindings marks only the file', () => {
  assert.deepEqual(references([
    ['user', file([], [], [dependency('a', [], true)])],
    ['a', file([['x']])],
  ]), { names: new Set(), files: new Set(['a']) });
});

test('a whole-file dependency with bindings marks the file and the bound definition', () => {
  assert.deepEqual(references([
    ['user', file([], [], [dependency('a', ['default'], true)])],
    ['a', file([['default'], ['unused']])],
  ]), { names: new Set(['a\0default']), files: new Set(['a']) });
});

test('a star target is a referenced file and names resolve through it', () => {
  assert.deepEqual(references([
    ['user', file([], [], [dependency('barrel', ['x'])])],
    ['barrel', file([], ['a'])],
    ['a', file([['x']])],
  ]), { names: new Set(['a\0x']), files: new Set(['a']) });
});

test('missing targets and names add no definition', () => {
  assert.deepEqual(references([
    ['user', file([], [], [dependency('gone', ['x']), dependency('a', ['absent'])])],
    ['a', file([['x']])],
  ]), { names: new Set(), files: new Set() });
});

test('an explicit default alias reaches the original default export', () => {
  assert.deepEqual(references([
    ['user', file([], [], [dependency('a', ['renamed'])])],
    ['a', file([['renamed', from('b', 'default')]])],
    ['b', file([['default']])],
  ]), { names: new Set(['b\0default']), files: new Set() });
});

test('a re-export cycle adds no definition', () => {
  assert.deepEqual(references([
    ['user', file([], [], [dependency('a', ['x'])])],
    ['a', file([['x', from('b', 'x')]])],
    ['b', file([['x', from('a', 'x')]])],
  ]), { names: new Set(), files: new Set() });
});
