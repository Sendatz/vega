import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';
import { bindingNames, sharesNameWithValue } from './architecture-value-names.js';

const declarationForms = ['type T = string;', 'interface T { value: string }'] as const;

function parse(source: string): ts.SourceFile {
  return ts.createSourceFile('subject.ts', source, ts.ScriptTarget.Latest, true);
}

function assertShares(values: readonly string[], expected: boolean): void {
  for (const form of declarationForms) {
    for (const value of values) {
      const declaration = parse(`${form}\n${value}`).statements[0];
      assert.ok(declaration !== undefined && (ts.isTypeAliasDeclaration(declaration) || ts.isInterfaceDeclaration(declaration)));
      assert.equal(sharesNameWithValue(declaration), expected, `${form} ${value}`);
    }
  }
}

test('bindingNames flattens nested destructuring and skips array holes', () => {
  const statement = parse('const { a: b, c: [, d, { e }], ...rest } = source;').statements[0];
  assert.ok(statement !== undefined && ts.isVariableStatement(statement));
  const names = statement.declarationList.declarations.flatMap((declaration) => bindingNames(declaration.name));
  assert.deepEqual(names.map((name) => name.text), ['b', 'd', 'e', 'rest']);
});

test('top-level variables compete, including destructured aliases', () => {
  assertShares([
    'const T = 1;',
    'let T = 1;',
    'var T = 1;',
    'const first = 1, T = 2;',
    'const { other: T } = source;',
    'const { outer: { inner: [, T] } } = source;',
    'const [, ...T] = source;',
  ], true);
});

test('same-name imports compete, even when type-only', () => {
  assertShares([
    "import T from './x.js';",
    "import * as T from './x.js';",
    "import { T } from './x.js';",
    "import { other as T } from './x.js';",
    "import def, { T } from './x.js';",
    "import type { T } from './x.js';",
    "import type T from './x.js';",
    "import T = require('./x.js');",
  ], true);
});

test('functions, classes, enums, and namespaces compete', () => {
  assertShares([
    'function T() {}',
    'class T {}',
    'enum T { a }',
    'namespace T { export const value = 1; }',
  ], true);
});

test('var hoisted to module scope from a block or loop competes', () => {
  assertShares([
    '{ var T = 1; }',
    'if (ready) { var T = 1; }',
    'for (var T = 0; T < 1; T++) {}',
    'for (const item of items) { var T = item; }',
    'while (ready) { var { other: T } = source; }',
    'try {} catch { var T = 1; }',
  ], true);
});

test('bindings scoped away from the module do not compete', () => {
  assertShares([
    '{ const T = 1; }',
    '{ let T = 1; }',
    'for (let T = 0; T < 1; T++) {}',
    'function run() { var T = 1; }',
    'const run = () => { var T = 1; };',
    'const holder = { run() { var T = 1; } };',
    'class Holder { static { var T = 1; } }',
    'namespace Outer { var T = 1; }',
    'namespace Outer { export function T() {} }',
  ], false);
});

test('property names and different local aliases do not compete', () => {
  assertShares([
    '',
    'const { T: other } = source;',
    'const holder = { T: 1 };',
    'holder.T = 1;',
    "import { T as other } from './x.js';",
    "import other from './x.js';",
    "import * as other from './x.js';",
    "import './x.js';",
    'function run(T: number) {}',
  ], false);
});
