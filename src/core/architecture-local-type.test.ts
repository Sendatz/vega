import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';
import { hasModifier, localTypeName } from './architecture-local-type.js';

const declarationForms = ['type T = string;', 'interface T { value: string }'] as const;

function parse(source: string): ts.SourceFile {
  return ts.createSourceFile('subject.ts', source, ts.ScriptTarget.Latest, true);
}

function resolve(source: string): string | undefined {
  const sourceFile = parse(source);
  const assignment = sourceFile.statements.find(ts.isExportAssignment);
  assert.ok(assignment !== undefined, source);
  return localTypeName(sourceFile, assignment.expression);
}

function assertResolves(extras: readonly string[], expected: string | undefined): void {
  for (const form of declarationForms) {
    for (const extra of extras) {
      assert.equal(resolve(`${form}\n${extra}\nexport default T;`), expected, `${form} ${extra}`);
    }
  }
}

test('hasModifier reports only the requested modifier', () => {
  const [exported, plain, expression] = parse('export default class A {}\nconst b = 1;\nb;').statements;
  assert.ok(exported !== undefined && plain !== undefined && expression !== undefined);
  assert.equal(hasModifier(exported, ts.SyntaxKind.DefaultKeyword), true);
  assert.equal(hasModifier(exported, ts.SyntaxKind.DeclareKeyword), false);
  assert.equal(hasModifier(plain, ts.SyntaxKind.DefaultKeyword), false);
  assert.equal(hasModifier(expression, ts.SyntaxKind.DefaultKeyword), false);
});

test('a single local interface or type alias resolves to its name', () => {
  assertResolves([''], 'T');
});

test('a name without a local type declaration does not resolve', () => {
  assert.equal(resolve('export default T;'), undefined);
  assert.equal(resolve('type U = string;\nexport default T;'), undefined);
  assert.equal(resolve("import type { T } from './x.js';\nexport default T;"), undefined);
});

test('a non-identifier expression does not resolve', () => {
  for (const expression of ['(T)', 'T as unknown', 'T.value', "'T'"]) {
    assert.equal(resolve(`type T = string;\nexport default ${expression};`), undefined, expression);
  }
});

test('duplicate type declarations do not resolve', () => {
  assertResolves(['type T = number;', 'interface T { other: number }'], undefined);
});

test('a second default export does not resolve', () => {
  assertResolves([
    'export default T;',
    'export default function other() {}',
    'export default class Other {}',
    'export default interface Other {}',
    'const other = 1; export { other as default };',
    "export { other as default } from './x.js';",
    "export { default } from './x.js';",
    "export * as default from './x.js';",
  ], undefined);
});

test('exports that are not default do not block', () => {
  assertResolves([
    "export * from './x.js';",
    "export * as other from './x.js';",
    "export { default as other } from './x.js';",
    'export const other = 1;',
  ], 'T');
});

test('a competing value or hoisted var does not resolve', () => {
  assertResolves([
    'const T = 1;',
    'function T() {}',
    "import T from './x.js';",
    'if (true) { var T = 1; }',
  ], undefined);
});

test('a nested local variable and a renamed-away import do not block', () => {
  assertResolves([
    'function other() { const T = 1; return T; }',
    '{ const T = 1; }',
    "import { T as other } from './x.js';",
  ], 'T');
});
