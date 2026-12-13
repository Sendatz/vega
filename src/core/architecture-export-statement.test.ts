import assert from 'node:assert/strict';
import { test } from 'node:test';
import ts from 'typescript';
import { createExportRecorder, type ExportEntry } from './architecture-export-record.js';
import { collectExportStatement } from './architecture-export-statement.js';

type Facts = Parameters<typeof collectExportStatement>[2] & { readonly exports: Map<string, ExportEntry> };
type Dependency = Parameters<Parameters<typeof collectExportStatement>[4]>;

function collect(lines: readonly string[]) {
  const sourceFile = ts.createSourceFile('subject.ts', lines.join('\n'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const facts: Facts = { exports: new Map(), bindings: new Map(), imports: new Map(), stars: [] };
  const dependencies: Dependency[] = [];
  const addExport = createExportRecorder(sourceFile, facts);
  for (const statement of sourceFile.statements) {
    collectExportStatement(sourceFile, statement, facts, addExport, (...call) => {
      dependencies.push(call);
      return call[0] === './missing' ? undefined : `/repo/${call[0].slice(2)}.ts`;
    });
  }
  return { sourceFile, facts, dependencies };
}

test('export statements record exports, bindings and dependencies in source order', () => {
  const { sourceFile, facts, dependencies } = collect([
    "import { dep } from './dep';",
    "import eq = require('./eq');",
    'type Alias = string;',
    'export default Alias;',
    "export { a as b } from './named';",
    "export * from './star';",
    "export * as ns from './space';",
    "export { gone } from './missing';",
    'export { Alias as Renamed };',
    'export const x = 1, { y, z: [w] } = o;',
    'export function run() {}',
    'const hidden = 1;',
    'function concealed() {}',
  ]);

  assert.deepEqual([...facts.exports.values()], [
    { name: 'default', kind: 'local', line: 4, column: 1, typeOnlyName: 'Alias', typeOnly: true },
    { name: 'b', kind: 'local', line: 5, column: 10, from: { target: '/repo/named.ts', imported: 'a' } },
    { name: 'ns', kind: 'namespace', line: 7, column: 8 },
    { name: 'Renamed', kind: 'local', line: 9, column: 10, local: 'Alias', typeOnly: true },
    { name: 'x', kind: 'local', line: 10, column: 14 },
    { name: 'y', kind: 'local', line: 10, column: 23 },
    { name: 'w', kind: 'local', line: 10, column: 30 },
    { name: 'run', kind: 'local', line: 11, column: 17 },
  ]);
  const assignment = sourceFile.statements[3];
  const namespace = sourceFile.statements[6];
  assert.ok(assignment !== undefined && namespace !== undefined && ts.isExportDeclaration(namespace));
  assert.deepEqual([...facts.bindings], [
    ['default', [`${assignment.pos}`]],
    ['b', [{ target: '/repo/named.ts', imported: 'a' }]],
    ['ns', [`${namespace.exportClause?.pos}`]],
    ['gone', [{ specifier: './missing', imported: 'gone' }]],
    ['Renamed', [{ reference: 'Alias' }]],
    ['x', ['x']],
    ['y', ['y']],
    ['w', ['w']],
    ['run', ['run']],
  ]);
  assert.deepEqual(facts.stars, ['/repo/star.ts']);
  assert.deepEqual(dependencies.map(([specifier, node, bindings, wholeFile]) => [
    specifier, sourceFile.statements.findIndex((statement) => statement === node), bindings.map((bound) => [bound.imported, bound.local]), wholeFile,
  ]), [
    ['./named', 4, [['a', 'b']], false],
    ['./star', 5, [], true],
    ['./space', 6, [], true],
    ['./missing', 7, [['gone', 'gone']], false],
  ]);
});

test('imports, export equals and unexported statements record nothing', () => {
  const { facts, dependencies } = collect([
    "import { dep } from './dep';",
    "import eq = require('./eq');",
    'interface Shape {}',
    'const hidden = 1;',
    'run(hidden);',
    'export = hidden;',
  ]);

  assert.deepEqual([...facts.exports], []);
  assert.deepEqual([...facts.bindings], []);
  assert.deepEqual(facts.stars, []);
  assert.deepEqual(dependencies, []);
});
