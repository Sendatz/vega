import assert from 'node:assert/strict';
import { test } from 'node:test';
import ts from 'typescript';
import { collectExportDeclaration } from './architecture-reexports.js';

type Facts = Parameters<typeof collectExportDeclaration>[2];

function collect(text: string, target?: string): {
  statement: ts.ExportDeclaration;
  facts: Facts;
  calls: { callback: 'addExport' | 'addDependency'; args: unknown[] }[];
} {
  const sourceFile = ts.createSourceFile('sample.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const [statement] = sourceFile.statements;
  assert.ok(statement !== undefined && ts.isExportDeclaration(statement));
  const facts: Facts = { bindings: new Map(), imports: new Map(), stars: [] };
  const calls: { callback: 'addExport' | 'addDependency'; args: unknown[] }[] = [];
  collectExportDeclaration(
    sourceFile,
    statement,
    facts,
    (...args) => { calls.push({ callback: 'addExport', args }); },
    (...args) => {
      calls.push({ callback: 'addDependency', args });
      return target;
    },
  );
  return { statement, facts, calls };
}

function named(statement: ts.ExportDeclaration): readonly ts.ExportSpecifier[] {
  const clause = statement.exportClause;
  assert.ok(clause !== undefined && ts.isNamedExports(clause));
  return clause.elements;
}

test('local aliases are exported in order without a dependency', () => {
  const { statement, facts, calls } = collect('export { a as b, c };', '/m.ts');
  const [first, second] = named(statement);
  assert.deepEqual(calls.map((call) => call.callback), ['addExport', 'addExport']);
  assert.deepEqual(calls.map((call) => call.args.length), [4, 4]);
  assert.equal(calls[0]?.args[1], first);
  assert.equal(calls[1]?.args[1], second);
  assert.deepEqual(calls.map(({ args: [name, , from, local] }) => [name, from, local]), [
    ['b', undefined, 'a'],
    ['c', undefined, 'c'],
  ]);
  assert.deepEqual(facts.stars, []);
  assert.equal(facts.bindings.size, 0);
});

for (const target of ['/m.ts', undefined]) {
  test(`star re-export ${target === undefined ? 'skips an unresolved' : 'records a resolved'} target`, () => {
    const { statement, facts, calls } = collect("export * from './m.js';", target);
    assert.deepEqual(calls.map((call) => call.callback), ['addDependency']);
    assert.equal(calls[0]?.args[1], statement);
    assert.deepEqual([calls[0]?.args[0], calls[0]?.args[2], calls[0]?.args[3], calls[0]?.args.length], ['./m.js', [], true, 4]);
    assert.deepEqual(facts.stars, target === undefined ? [] : [target]);
  });

  test(`namespace re-export is exported when the target is ${target ?? 'unresolved'}`, () => {
    const { statement, facts, calls } = collect("export * as all from './m.js';", target);
    assert.deepEqual(calls.map((call) => call.callback), ['addDependency', 'addExport']);
    assert.equal(calls[0]?.args[1], statement);
    assert.deepEqual([calls[0]?.args[0], calls[0]?.args[2], calls[0]?.args[3], calls[0]?.args.length], ['./m.js', [], true, 4]);
    assert.equal(calls[1]?.args[1], statement.exportClause);
    assert.deepEqual(
      [calls[1]?.args[0], calls[1]?.args[2], calls[1]?.args[3], calls[1]?.args[4], calls[1]?.args.length],
      ['all', undefined, undefined, 'namespace', 5],
    );
    assert.deepEqual(facts.stars, []);
  });
}

const binding = (
  imported: string, local: string, typeOnly: boolean, start: number, oldText: string, column: number,
): unknown => ({
  imported, local, typeOnly, start, end: start + oldText.length, oldText,
  importedSpan: [oldText.startsWith('type ') ? 5 : 0, (oldText.startsWith('type ') ? 5 : 0) + imported.length],
  line: 1, column, editable: true,
});

test('resolved named re-exports pass type-only flags, spans and source identity', () => {
  const { statement, facts, calls } = collect("export { A as B, type C, default as D } from './m.js';", '/m.ts');
  const [first, second, third] = named(statement);
  assert.deepEqual(calls.map((call) => call.callback), ['addDependency', 'addExport', 'addExport', 'addExport']);
  assert.equal(calls[0]?.args[1], statement);
  assert.deepEqual([calls[0]?.args[0], calls[0]?.args[2], calls[0]?.args[3], calls[0]?.args.length], [
    './m.js',
    [binding('A', 'B', false, 9, 'A as B', 10), binding('C', 'C', true, 17, 'type C', 18), binding('default', 'D', false, 25, 'default as D', 26)],
    false,
    4,
  ]);
  assert.equal(calls[1]?.args[1], first);
  assert.equal(calls[2]?.args[1], second);
  assert.equal(calls[3]?.args[1], third);
  assert.deepEqual(calls.slice(1).map(({ args }) => [args[0], args[2], args.length]), [
    ['B', { target: '/m.ts', imported: 'A' }, 3],
    ['C', { target: '/m.ts', imported: 'C' }, 3],
    ['D', { target: '/m.ts', imported: 'default' }, 3],
  ]);
  assert.equal(facts.bindings.size, 0);
});

test('statement-level type-only re-export marks every binding', () => {
  const { calls } = collect("export type { A } from './m.js';", '/m.ts');
  assert.deepEqual(calls[0]?.args[2], [binding('A', 'A', true, 14, 'A', 15)]);
});

test('unresolved named re-exports retain explicit bindings without exporting', () => {
  const { facts, calls } = collect("export { A as B, C } from 'missing';");
  assert.deepEqual(calls.map((call) => call.callback), ['addDependency']);
  assert.deepEqual([...facts.bindings], [
    ['B', [{ specifier: 'missing', imported: 'A' }]],
    ['C', [{ specifier: 'missing', imported: 'C' }]],
  ]);
  assert.deepEqual(facts.stars, []);
});

function collectModule(text: string): Facts {
  const sourceFile = ts.createSourceFile('sample.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const facts: Facts = { bindings: new Map(), imports: new Map(), stars: [] };
  for (const statement of sourceFile.statements) {
    assert.ok(ts.isExportDeclaration(statement));
    collectExportDeclaration(sourceFile, statement, facts, () => {}, (specifier) =>
      specifier === 'missing' ? undefined : `/${specifier}.ts`);
  }
  return facts;
}

for (const [order, text, typeOnlyIndex] of [
  ['type-only first', "export type * from 'm'; export * from 'm';", 0],
  ['type-only second', "export * from 'm'; export type * from 'm';", 1],
] as const) {
  test(`same-target stars with the ${order} mark only the type-only position`, () => {
    const facts = collectModule(text);
    assert.deepEqual(facts.stars, ['/m.ts', '/m.ts']);
    assert.deepEqual(facts.typeOnlyStarIndices, new Set([typeOnlyIndex]));
  });
}

test('type-only star indices follow the order of resolved stars', () => {
  const facts = collectModule(`
    export type * from 'missing';
    export type * from 'a';
    export * from 'b';
    export * from 'missing';
    export type * from 'c';
  `);
  assert.deepEqual(facts.stars, ['/a.ts', '/b.ts', '/c.ts']);
  assert.deepEqual(facts.typeOnlyStarIndices, new Set([0, 2]));
});

for (const [kind, text, stars] of [
  ['an unresolved type-only star', "export type * from 'missing';", []],
  ['a type-only namespace re-export', "export type * as all from 'm';", []],
  ['type-only named re-exports', "export type { A } from 'm'; export { type B } from 'm';", []],
  ['normal stars', "export * from 'a'; export * from 'b'; export * from 'a';", ['/a.ts', '/b.ts', '/a.ts']],
] as const) {
  test(`${kind} adds no type-only star property`, () => {
    const facts = collectModule(text);
    assert.deepEqual(facts.stars, stars);
    assert.equal(Object.hasOwn(facts, 'typeOnlyStarIndices'), false);
  });
}

test('type-only star indices are not shared between modules', () => {
  const first = collectModule("export type * from 'a';");
  const second = collectModule("export * from 'a'; export type * from 'b';");
  assert.deepEqual(first.typeOnlyStarIndices, new Set([0]));
  assert.deepEqual(second.typeOnlyStarIndices, new Set([1]));
});
