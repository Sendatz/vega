import assert from 'node:assert/strict';
import test from 'node:test';
import { collectFacts, type FileFacts } from './architecture-facts.js';
import { createSnapshotResolver } from './snapshot-resolver.js';

const resolve = createSnapshotResolver(new Set([
  'src/view.tsx', 'src/entry.mts', 'src/dep.ts', 'src/named.ts', 'src/star.ts', 'src/space.ts', 'src/lazy.ts',
]));

const body = 'const a = input + 1; const b = a * 2; const c = b - 3; const d = c / 4; const e = d + a + b + c; return e + d + c + b + a;';

function collect(file: string, lines: readonly string[]): FileFacts {
  return collectFacts(file, lines.join('\n'), resolve);
}

function dependencySummary(facts: FileFacts) {
  return facts.dependencies.map(({ specifier, target, line, column, wholeFile }) => ({ specifier, target, line, column, wholeFile }));
}

const empty: FileFacts = {
  exports: new Map(), bindings: new Map(), stars: [], imports: new Map(), dependencies: [], functions: [], stateCandidates: [],
};

test('a tsx file with JSX fills imports, dependencies, exports, functions and state candidates', () => {
  const facts = collect('src/view.tsx', [
    "import { dep } from './dep';",
    'export interface Request { isLoading: boolean; isLoaded: boolean }',
    "export const View = () => <div onClick={() => import('./lazy')}>{dep}</div>;",
    `export function large(input: number) { ${body} }`,
  ]);

  assert.deepEqual([...facts.imports], [['dep', { target: 'src/dep.ts', imported: 'dep' }]]);
  assert.deepEqual(dependencySummary(facts), [
    { specifier: './dep', target: 'src/dep.ts', line: 1, column: 1, wholeFile: false },
    { specifier: './lazy', target: 'src/lazy.ts', line: 3, column: 47, wholeFile: true },
  ]);
  assert.deepEqual([...facts.exports.values()], [
    { name: 'Request', kind: 'local', line: 2, column: 18 },
    { name: 'View', kind: 'local', line: 3, column: 14 },
    { name: 'large', kind: 'local', line: 4, column: 17 },
  ]);
  assert.deepEqual([...facts.bindings], [['Request', ['Request']], ['View', ['View']], ['large', ['large']]]);
  assert.deepEqual(facts.stars, []);
  assert.deepEqual(facts.functions.map(({ file, name, line, column }) => ({ file, name, line, column })), [
    { file: 'src/view.tsx', name: 'large', line: 4, column: 1 },
  ]);
  assert.deepEqual(facts.stateCandidates.map(({ kind, file, line, column }) => ({ kind, file, line, column })), [
    { kind: 'invalid-state-candidate', file: 'src/view.tsx', line: 2, column: 1 },
  ]);
});

test('an mts import alias stays distinct from an export with the imported name', () => {
  const facts = collect('src/entry.mts', [
    "import { dep as local } from './dep.js';",
    'export const dep = local;',
    'export { local };',
  ]);

  assert.deepEqual([...facts.imports], [['local', { target: 'src/dep.ts', imported: 'dep' }]]);
  assert.deepEqual([...facts.exports.values()], [
    { name: 'dep', kind: 'local', line: 2, column: 14 },
    { name: 'local', kind: 'local', line: 3, column: 10, local: 'local' },
  ]);
  assert.deepEqual([...facts.bindings], [['dep', ['dep']], ['local', [{ reference: 'local' }]]]);
  assert.deepEqual(facts.dependencies, [{
    file: 'src/entry.mts', specifier: './dep.js', target: 'src/dep.ts', line: 1, column: 1, wholeFile: false,
    bindings: [{
      imported: 'dep', local: 'local', typeOnly: false, start: 9, end: 21, oldText: 'dep as local',
      importedSpan: [0, 3], line: 1, column: 10, editable: true,
    }],
  }]);
});

test('named, star and namespace re-exports record resolved and unresolved targets', () => {
  const facts = collect('src/entry.mts', [
    "export { a as b } from './named';",
    "export * from './star';",
    "export * as space from './space';",
    "export { gone } from './missing';",
    "export * from './absent';",
    "import { lost } from './nowhere';",
    "import eq = require('./dep');",
  ]);

  assert.deepEqual([...facts.exports.values()], [
    { name: 'b', kind: 'local', line: 1, column: 10, from: { target: 'src/named.ts', imported: 'a' } },
    { name: 'space', kind: 'namespace', line: 3, column: 8 },
  ]);
  assert.deepEqual([...facts.bindings].map(([name, bound]) => [name, bound.length]), [['b', 1], ['space', 1], ['gone', 1]]);
  assert.deepEqual(facts.bindings.get('b'), [{ target: 'src/named.ts', imported: 'a' }]);
  assert.deepEqual(facts.bindings.get('gone'), [{ specifier: './missing', imported: 'gone' }]);
  assert.deepEqual(facts.stars, ['src/star.ts']);
  assert.deepEqual([...facts.imports], []);
  assert.deepEqual(dependencySummary(facts), [
    { specifier: './named', target: 'src/named.ts', line: 1, column: 1, wholeFile: false },
    { specifier: './star', target: 'src/star.ts', line: 2, column: 1, wholeFile: true },
    { specifier: './space', target: 'src/space.ts', line: 3, column: 1, wholeFile: true },
    { specifier: './dep', target: 'src/dep.ts', line: 7, column: 1, wholeFile: true },
  ]);
});

test('static dependencies are recorded before an earlier nested dynamic import', () => {
  const facts = collect('src/entry.mts', [
    "export function load() { return () => import('./lazy'); }",
    "import { dep } from './dep';",
  ]);

  assert.deepEqual(dependencySummary(facts), [
    { specifier: './dep', target: 'src/dep.ts', line: 2, column: 1, wholeFile: false },
    { specifier: './lazy', target: 'src/lazy.ts', line: 1, column: 39, wholeFile: true },
  ]);
});

test('each call returns its own seven collections', () => {
  const lines = [
    "import { dep } from './dep';",
    "export * from './star';",
    'export interface Request { isLoading: boolean; isLoaded: boolean }',
    `export function large(input: number) { ${body} }`,
  ];
  const first = collect('src/entry.mts', lines);
  const second = collect('src/entry.mts', lines);
  const blank = collect('src/entry.mts', []);

  assert.deepEqual(second, first);
  assert.deepEqual(blank, empty);
  for (const facts of [second, blank]) {
    for (const key of Object.keys(empty) as (keyof FileFacts)[]) assert.notEqual(facts[key], first[key], key);
  }
  assert.deepEqual(
    Object.values(first).map((value: FileFacts[keyof FileFacts]) => Array.isArray(value) ? value.length : value.size),
    [2, 2, 1, 1, 2, 1, 1],
  );
});
