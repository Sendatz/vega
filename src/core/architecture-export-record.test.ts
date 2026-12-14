import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';
import { collectDeclaredExports } from './architecture-declared-exports.js';
import type { ExplicitBinding, ImportSource } from './architecture-export-identity.js';
import { suppliesReplacement } from './architecture-export-origins.js';
import { createExportRecorder, type ExportEntry } from './architecture-export-record.js';
import { collectSnapshotFacts } from './architecture-facts.js';
import { collectExportDeclaration } from './architecture-reexports.js';

function setup(text: string) {
  const sourceFile = ts.createSourceFile('subject.ts', text, ts.ScriptTarget.Latest, true);
  const facts = {
    exports: new Map<string, ExportEntry>(),
    bindings: new Map<string, ExplicitBinding[]>(),
    imports: new Map<string, ImportSource>(),
    stars: [] as string[],
  };
  return { sourceFile, facts, addExport: createExportRecorder(sourceFile, facts) };
}

function statementAt(sourceFile: ts.SourceFile, index: number): ts.Statement {
  const statement = sourceFile.statements[index];
  assert.ok(statement !== undefined);
  return statement;
}

test('a local alias is bound as a reference to the local name', () => {
  const { sourceFile, facts, addExport } = setup('export { a as b };');
  const statement = statementAt(sourceFile, 0);
  assert.ok(ts.isExportDeclaration(statement));
  collectExportDeclaration(sourceFile, statement, facts, addExport, () => undefined);
  assert.deepEqual(facts.bindings.get('b'), [{ reference: 'a' }]);
  assert.deepStrictEqual(facts.exports.get('b'), { name: 'b', kind: 'local', line: 1, column: 10, local: 'a' });
});

test('a resolved re-export is bound to its explicit source', () => {
  const { sourceFile, facts, addExport } = setup("export { a as b } from './m.js';");
  const statement = statementAt(sourceFile, 0);
  assert.ok(ts.isExportDeclaration(statement));
  collectExportDeclaration(sourceFile, statement, facts, addExport, () => '/m.ts');
  const from = { target: '/m.ts', imported: 'a' };
  assert.deepEqual(facts.bindings.get('b'), [from]);
  assert.deepStrictEqual(facts.exports.get('b'), { name: 'b', kind: 'local', line: 1, column: 10, from });
});

test('an explicit source wins over the specifier reference and the local name', () => {
  const { sourceFile, facts, addExport } = setup('export { a as b };');
  const statement = statementAt(sourceFile, 0);
  assert.ok(ts.isExportDeclaration(statement) && statement.exportClause !== undefined && ts.isNamedExports(statement.exportClause));
  const [specifier] = statement.exportClause.elements;
  assert.ok(specifier !== undefined);
  const from = { target: '/m.ts', imported: 'a' };
  addExport('b', specifier, from, 'a');
  assert.deepEqual(facts.bindings.get('b'), [from]);
  assert.deepStrictEqual(facts.exports.get('b'), { name: 'b', kind: 'local', line: 1, column: 10, from, local: 'a' });
});

test('a named default declaration binds its name without a local', () => {
  for (const text of ['export default function run() {}', 'export default class run {}', 'export default interface run {}']) {
    const { sourceFile, facts, addExport } = setup(text);
    addExport('default', statementAt(sourceFile, 0));
    assert.deepEqual(facts.bindings.get('default'), ['run'], text);
    assert.deepStrictEqual(facts.exports.get('default'), {
      name: 'default', kind: 'local', line: 1, column: 1, ...(text.includes('interface') ? { typeOnly: true } : {}),
    }, text);
  }
});

test('the local of a default declaration wins over its declared name', () => {
  const { sourceFile, facts, addExport } = setup('export default function run() {}');
  addExport('default', statementAt(sourceFile, 0), undefined, 'other');
  assert.deepEqual(facts.bindings.get('default'), ['other']);
});

test('declared exports bind their own names', () => {
  const { sourceFile, facts, addExport } = setup('export function run() {}\nexport const first = 1;');
  for (const statement of sourceFile.statements) collectDeclaredExports(statement, addExport);
  assert.deepEqual([...facts.bindings], [['run', ['run']], ['first', ['first']]]);
  assert.deepStrictEqual([...facts.exports.values()], [
    { name: 'run', kind: 'local', line: 1, column: 17 },
    { name: 'first', kind: 'local', line: 2, column: 14 },
  ]);
});

test('a namespace export and an export assignment are bound by node position', () => {
  const namespace = setup("export * as all from './m.js';");
  const statement = statementAt(namespace.sourceFile, 0);
  assert.ok(ts.isExportDeclaration(statement) && statement.exportClause !== undefined);
  collectExportDeclaration(namespace.sourceFile, statement, namespace.facts, namespace.addExport, () => '/m.ts');
  const { pos } = statement.exportClause;
  assert.notEqual(pos, statement.exportClause.getStart(namespace.sourceFile));
  assert.deepEqual(namespace.facts.bindings.get('all'), [`${pos}`]);
  assert.deepStrictEqual(namespace.facts.exports.get('all'), { name: 'all', kind: 'namespace', line: 1, column: 8 });

  const assignment = setup('const a = 1;\nexport default a;');
  const node = statementAt(assignment.sourceFile, 1);
  assert.notEqual(node.pos, node.getStart(assignment.sourceFile));
  assignment.addExport('default', node);
  assert.deepEqual(assignment.facts.bindings.get('default'), [`${node.pos}`]);
});

test('typeOnlyName is recorded for a default export only when given', () => {
  const { sourceFile, facts, addExport } = setup('interface Shape {}\nexport default Shape;');
  const node = statementAt(sourceFile, 1);
  addExport('default', node, undefined, undefined, 'local', 'Shape');
  assert.deepStrictEqual(facts.exports.get('default'), { name: 'default', kind: 'local', line: 2, column: 1, typeOnlyName: 'Shape', typeOnly: true });
  addExport('default', node);
  assert.deepStrictEqual(facts.exports.get('default'), { name: 'default', kind: 'local', line: 2, column: 1 });
});

test('positions are one-based and skip leading comments', () => {
  const { sourceFile, facts, addExport } = setup('// lead\n/** doc */ export default function run() {}');
  addExport('default', statementAt(sourceFile, 0));
  const entry = facts.exports.get('default');
  assert.deepEqual([entry?.line, entry?.column], [2, 12]);
});

test('a repeated name keeps every binding and only the last entry', () => {
  const { sourceFile, facts, addExport } = setup('export const a = 1;\nexport { b as a };');
  const declared = statementAt(sourceFile, 0);
  const listed = statementAt(sourceFile, 1);
  collectDeclaredExports(declared, addExport);
  assert.ok(ts.isExportDeclaration(listed));
  collectExportDeclaration(sourceFile, listed, facts, addExport, () => undefined);
  assert.deepEqual(facts.bindings.get('a'), ['a', { reference: 'b' }]);
  assert.deepStrictEqual([...facts.exports.values()], [{ name: 'a', kind: 'local', line: 2, column: 10, local: 'b' }]);
});

function declared(text: string) {
  const { sourceFile, facts, addExport } = setup(text);
  for (const statement of sourceFile.statements) {
    if (ts.canHaveModifiers(statement)
      && ts.getModifiers(statement)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) {
      collectDeclaredExports(statement, addExport);
    }
  }
  return facts.exports;
}

test('a directly exported interface or type alias is marked type-only', () => {
  assert.deepStrictEqual([...declared('export interface Shape {}\nexport type Name = string;').values()], [
    { name: 'Shape', kind: 'local', line: 1, column: 18, typeOnly: true },
    { name: 'Name', kind: 'local', line: 2, column: 13, typeOnly: true },
  ]);
});

test('runtime declarations carry no type-only marker', () => {
  const exports = declared(
    'export const a = 1;\nexport function b() {}\nexport class C {}\nexport enum D {}\nexport namespace E { export const e = 1; }',
  );
  assert.deepEqual([...exports.keys()], ['a', 'b', 'C', 'D', 'E']);
  for (const entry of exports.values()) assert.equal('typeOnly' in entry, false, entry.name);
});

test('an exported value keeps a same-named type available as a value in either order', () => {
  for (const text of [
    'export const Shape = 1;\nexport interface Shape {}',
    'export interface Shape {}\nexport const Shape = 1;',
    'export const Shape = 1;\nexport type Shape = number;',
    'export type Shape = number;\nexport const Shape = 1;',
    'export const Shape = 1;\nexport interface Shape {}\nexport interface Shape {}',
  ]) {
    const entry = declared(text).get('Shape');
    assert.ok(entry !== undefined, text);
    assert.equal('typeOnly' in entry, false, text);
  }
});

test('repeated interfaces stay type-only', () => {
  assert.deepStrictEqual([...declared('export interface Shape {}\nexport interface Shape {}').values()], [
    { name: 'Shape', kind: 'local', line: 2, column: 18, typeOnly: true },
  ]);
});

test('an unexported local value does not remove the type-only marker', () => {
  assert.equal(declared('const Shape = 1;\nexport interface Shape {}').get('Shape')?.typeOnly, true);
});

test('an unrelated exported value does not affect the type-only marker', () => {
  const exports = declared('export const a = 1;\nexport interface Shape {}\nexport const b = 2;');
  assert.deepEqual([...exports.values()].map((entry) => [entry.name, entry.typeOnly]), [
    ['a', undefined], ['Shape', true], ['b', undefined],
  ]);
});

function supplies(barrel: string, name = 'modern'): { runtime: boolean; type: boolean } {
  const facts = collectSnapshotFacts(new Map([
    ['src/modern.ts', 'export class modern {}\nexport class other {}'],
    ['src/barrel.ts', barrel],
  ]));
  return {
    runtime: suppliesReplacement(facts, 'src/barrel.ts', name, false),
    type: suppliesReplacement(facts, 'src/barrel.ts', name, true),
  };
}

const typeSupplyOnly = { runtime: false, type: true };
const bothSupplies = { runtime: true, type: true };

test('a type-only module re-export supplies a class only as a type', () => {
  for (const text of [
    "export type { modern } from './modern.js';",
    "export { type modern } from './modern.js';",
  ]) assert.deepEqual(supplies(text), typeSupplyOnly, text);
  for (const text of [
    "export type { other as modern } from './modern.js';",
    "export { type other as modern } from './modern.js';",
  ]) assert.deepEqual(supplies(text), typeSupplyOnly, text);
});

test('a type-only local export of an imported class supplies it only as a type', () => {
  for (const text of [
    "import { modern } from './modern.js';\nexport type { modern };",
    "import { modern } from './modern.js';\nexport { type modern };",
  ]) assert.deepEqual(supplies(text), typeSupplyOnly, text);
  for (const text of [
    "import { modern } from './modern.js';\nexport type { modern as renamed };",
    "import { modern } from './modern.js';\nexport { type modern as renamed };",
  ]) assert.deepEqual(supplies(text, 'renamed'), typeSupplyOnly, text);
});

test('a type-only export of a local type alias supplies it only as a type', () => {
  for (const text of [
    'type Shape = number;\nexport type { Shape as modern };',
    'type Shape = number;\nexport { type Shape as modern };',
  ]) assert.deepEqual(supplies(text), typeSupplyOnly, text);
});

test('ordinary named exports still supply a value and a type', () => {
  for (const text of [
    "export { modern } from './modern.js';",
    "export { other as modern } from './modern.js';",
    "import { modern } from './modern.js';\nexport { modern };",
  ]) assert.deepEqual(supplies(text), bothSupplies, text);
});

test('a type specifier does not mark its value siblings', () => {
  for (const text of [
    "export { type other, modern } from './modern.js';",
    "import { modern, other } from './modern.js';\nexport { type other, modern };",
  ]) {
    assert.deepEqual(supplies(text), bothSupplies, text);
    assert.deepEqual(supplies(text, 'other'), typeSupplyOnly, text);
  }
});

test('a same-named exported value keeps a type-only specifier available as a value in either order', () => {
  for (const text of [
    'export const Shape = 1;\ntype Local = number;\nexport type { Local as Shape };',
    'type Local = number;\nexport type { Local as Shape };\nexport const Shape = 1;',
  ]) {
    const entry = collectSnapshotFacts(new Map([['src/barrel.ts', text]])).get('src/barrel.ts')?.exports.get('Shape');
    assert.ok(entry !== undefined, text);
    assert.equal('typeOnly' in entry, false, text);
  }
});

test('a type-only specifier is marked without moving its identity or position', () => {
  const { sourceFile, facts, addExport } = setup('export type { a as b };');
  const statement = statementAt(sourceFile, 0);
  assert.ok(ts.isExportDeclaration(statement));
  collectExportDeclaration(sourceFile, statement, facts, addExport, () => undefined);
  assert.deepEqual(facts.bindings.get('b'), [{ reference: 'a' }]);
  assert.deepStrictEqual(facts.exports.get('b'), { name: 'b', kind: 'local', line: 1, column: 15, local: 'a', typeOnly: true });
});

test('a specifier without parent pointers is read by its own modifier only', () => {
  for (const [text, expected] of [['export { type a };', true], ['export type { a };', undefined]] as const) {
    const sourceFile = ts.createSourceFile('subject.ts', text, ts.ScriptTarget.Latest, false);
    const { facts } = setup(text);
    const statement = statementAt(sourceFile, 0);
    assert.ok(ts.isExportDeclaration(statement));
    collectExportDeclaration(sourceFile, statement, facts, createExportRecorder(sourceFile, facts), () => undefined);
    assert.equal(facts.exports.get('a')?.typeOnly, expected, text);
  }
});

function defaultSupplies(source: string) {
  const facts = collectSnapshotFacts(new Map([
    ['src/source.ts', source],
    ['src/barrel.ts', "export { default as modern } from './source.js';"],
  ]));
  return {
    entry: facts.get('src/source.ts')?.exports.get('default'),
    runtime: suppliesReplacement(facts, 'src/barrel.ts', 'modern', false),
    type: suppliesReplacement(facts, 'src/barrel.ts', 'modern', true),
  };
}

test('a type-only default export supplies a replacement only as a type', () => {
  for (const source of [
    'export default interface T {}',
    'interface T {}\nexport default T;',
    'type T = number;\nexport default T;',
  ]) {
    const { entry, runtime, type } = defaultSupplies(source);
    assert.equal(entry?.typeOnly, true, source);
    assert.deepEqual({ runtime, type }, typeSupplyOnly, source);
  }
});

test('a class or function default export supplies a value and a type', () => {
  for (const source of ['export default class T {}', 'export default function T() {}']) {
    const { entry, runtime, type } = defaultSupplies(source);
    assert.ok(entry !== undefined, source);
    assert.equal('typeOnly' in entry, false, source);
    assert.deepEqual({ runtime, type }, bothSupplies, source);
  }
});
