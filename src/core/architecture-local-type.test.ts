import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';
import { hasModifier, localTypeName, localTypeOnlyNames } from './architecture-local-type.js';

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

function typeOnly(source: string): ReadonlySet<string> {
  return localTypeOnlyNames(parse(source));
}

test('local interfaces and type aliases are type-only names', () => {
  assert.deepEqual(typeOnly('interface A {}\ntype B = string;\nexport interface C {}\nexport type D = number;'), new Set(['A', 'B', 'C', 'D']));
  assert.deepEqual(typeOnly("const value = 1;\nfunction run() {}\nimport type { E } from './x.js';"), new Set());
});

test('repeated declarations are listed once', () => {
  assert.deepEqual(typeOnly('interface A { a: string }\ninterface A { b: string }\ntype B = string;\ntype B = number;'), new Set(['A', 'B']));
});

test('a same-name value excludes the name in either declaration order', () => {
  const values = [
    'const T = 1;',
    'function T() {}',
    'class T {}',
    "import T from './x.js';",
    'if (true) { var T = 1; }',
    'const { T } = source;',
    'const { inner: T } = source;',
    'const [, ...T] = source;',
  ];
  for (const form of declarationForms) {
    for (const value of values) {
      for (const source of [`${form}\n${value}`, `${value}\n${form}`]) {
        assert.deepEqual(typeOnly(`${source}\ntype Other = string;`), new Set(['Other']), source);
      }
    }
  }
});

test('nested declarations are not listed', () => {
  assert.deepEqual(
    typeOnly('function run() { interface A {} type B = string; }\n{ type C = string; }\nnamespace N { export type D = string; }'),
    new Set(),
  );
});

test('a nested value does not exclude a top-level type', () => {
  for (const nested of ['function run() { var T = 1; }', 'const run = () => { var T = 1; };', 'class C { run() { var T = 1; } }', '{ const T = 1; }']) {
    assert.deepEqual(typeOnly(`type T = string;\n${nested}`), new Set(['T']), nested);
  }
});

test('names from one source file do not leak into another', () => {
  const first = parse('type A = string;\ntype Shared = string;');
  const second = parse('type B = string;\nconst Shared = 1;\ntype Shared = string;');
  assert.deepEqual(localTypeOnlyNames(first), new Set(['A', 'Shared']));
  assert.deepEqual(localTypeOnlyNames(second), new Set(['B']));
  assert.deepEqual(localTypeOnlyNames(first), new Set(['A', 'Shared']));
});

function statementReads(size: number): number {
  const sourceFile = parse(Array.from({ length: size }, (_, index) => `interface I${index} {}`).join('\n'));
  let reads = 0;
  const statements = new Proxy(sourceFile.statements, {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) reads += 1;
      return Reflect.get(target, key, receiver);
    },
  });
  Object.defineProperty(sourceFile, 'statements', { value: statements });
  assert.equal(localTypeOnlyNames(sourceFile).size, size);
  return reads;
}

test('each statement is read a constant number of times however many types there are', () => {
  assert.equal(statementReads(800) / 800, statementReads(100) / 100);
});
