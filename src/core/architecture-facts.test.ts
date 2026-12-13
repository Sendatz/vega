import assert from 'node:assert/strict';
import test from 'node:test';
import { collectFacts, collectSnapshotFacts, type FileFacts } from './architecture-facts.js';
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
    { name: 'Request', kind: 'local', line: 2, column: 18, typeOnly: true },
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
    Object.values(first).map((value: FileFacts[keyof FileFacts]) => {
      assert.ok(value !== undefined);
      return Array.isArray(value) ? value.length : value.size;
    }),
    [2, 2, 1, 1, 2, 1, 1],
  );
});

const extensionSources: readonly (readonly [string, string])[] = [
  ['src/h.cjs', 'exports.h = 1;'],
  ['src/g.mjs', 'export const g = 1;'],
  ['src/f.jsx', 'export const f = () => <div />;'],
  ['src/e.js', 'export const e = 1;'],
  ['src/d.cts', 'export const d = 1;'],
  ['src/c.mts', 'export const c = 1;'],
  ['src/b.tsx', 'export const b = () => <div />;'],
  ['src/a.ts', "import { z } from './z.js';\nexport const a = z;"],
  ['src/z.ts', 'export const z = 1;'],
  ['src/Z.ts', ''],
  ['src/data.json', '{}'],
  ['src/readme.md', "import './a';"],
  ['src/style.css', ''],
  ['src/ts', ''],
];

test('a snapshot yields the same ordered facts for every insertion order', () => {
  const forward = collectSnapshotFacts(new Map(extensionSources));
  const backward = collectSnapshotFacts(new Map([...extensionSources].reverse()));

  assert.deepEqual([...forward.keys()], [
    'src/Z.ts', 'src/a.ts', 'src/b.tsx', 'src/c.mts', 'src/d.cts', 'src/e.js', 'src/f.jsx', 'src/g.mjs', 'src/h.cjs', 'src/z.ts',
  ]);
  assert.deepEqual([...backward], [...forward]);
  assert.deepEqual([...forward.get('src/a.ts')?.imports ?? []], [['z', { target: 'src/z.ts', imported: 'z' }]]);
  assert.deepEqual([...forward.get('src/b.tsx')?.exports.keys() ?? []], ['b']);
  assert.deepEqual(forward.get('src/Z.ts'), empty);
});

test('a snapshot records no dependency for a specifier outside it', () => {
  const facts = collectSnapshotFacts(new Map([
    ['src/a.ts', "import { x } from '../../outside';\nimport { y } from './data.json';\nimport { z } from './gone';"],
    ['src/data.json', '{}'],
  ]));

  assert.deepEqual([...facts.keys()], ['src/a.ts']);
  assert.deepEqual(facts.get('src/a.ts')?.dependencies, []);
});

test('an empty snapshot yields no facts', () => {
  assert.deepEqual([...collectSnapshotFacts(new Map())], []);
});

test('a snapshot does not resolve against files from an earlier call', () => {
  const importer = ['src/a.ts', "import { z } from './z.js';"] as const;
  const targets = (sources: ReadonlyMap<string, string>) =>
    collectSnapshotFacts(sources).get('src/a.ts')?.dependencies.map(({ target }) => target);

  assert.deepEqual(targets(new Map([importer, ['src/z.ts', '']])), ['src/z.ts']);
  assert.deepEqual(targets(new Map([importer])), []);
});
