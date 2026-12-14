import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';
import { erasedNamespaceNames, namespaceHasValue } from './architecture-namespace-value.js';

function parse(text: string, fileName = 'subject.ts'): ts.SourceFile {
  return ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
}

function erased(text: string, fileName?: string): string[] {
  return [...erasedNamespaceNames(parse(text, fileName))].sort();
}

function innermostNamespace(node: ts.Node): ts.ModuleDeclaration | undefined {
  const nested = ts.forEachChild(node, innermostNamespace);
  return nested ?? (ts.isModuleDeclaration(node) ? node : undefined);
}

function hasValue(text: string, fileName?: string): boolean {
  const sourceFile = parse(text, fileName);
  const namespace = innermostNamespace(sourceFile);
  assert.ok(namespace !== undefined);
  return namespaceHasValue(namespace, sourceFile);
}

const valueless = [
  'namespace X {}',
  'namespace X { export interface T {} }',
  'namespace X { export type T = string; }',
  'declare namespace X { const a: number; }',
  'export declare namespace X { function f(): void; }',
  'namespace X { export declare const a: number; }',
  'namespace X { export declare class C {} }',
  'namespace X { export const enum E { A } }',
  'namespace X { export import type a = A.b; }',
  'namespace X { import a = A.b; }',
  'namespace X { export namespace Y { export type T = string; } }',
  'namespace X.Y {}',
  'namespace X.Y { export type T = string; }',
  'declare namespace X.Y { const a: number; }',
];

test('a namespace without runtime members is erased', () => {
  for (const text of valueless) assert.deepEqual(erased(text), ['X'], text);
});

const concrete = [
  'namespace X { export const a = 1; }',
  'namespace X { export function f() {} }',
  'namespace X { export class C {} }',
  'namespace X { export enum E { A } }',
  'namespace X { export import a = A.b; }',
  'namespace X { export namespace Y { export const a = 1; } }',
  'namespace X.Y { export const a = 1; }',
  'namespace X { export type T = string; export const a = 1; }',
];

test('a namespace with a runtime member keeps its name', () => {
  for (const text of concrete) assert.deepEqual(erased(text), [], text);
});

const valueDeclarations = [
  'const X = 1;',
  'let X = 1;',
  'var X = 1;',
  '{ var X = 1; }',
  'function X() {}',
  'function X(a: string): void; function X() {}',
  'class X {}',
  'enum X { A }',
  'namespace X { export const a = 1; }',
  "import X from './x.js';",
  "import { X } from './x.js';",
  "import { a as X } from './x.js';",
  "import * as X from './x.js';",
  "import X = require('./x.js');",
  'import X = A.b;',
];

test('a merged value declaration keeps the name in either order', () => {
  for (const declaration of valueDeclarations) {
    for (const text of [`namespace X {}\n${declaration}`, `${declaration}\nnamespace X {}`]) {
      assert.deepEqual(erased(text), [], text);
    }
  }
});

const erasedDeclarations = [
  'interface X {}',
  'type X = string;',
  'declare const X: number;',
  '{ let X = 1; }',
  'function f() { var X = 1; }',
  'declare function X(): void;',
  'function X(): void;',
  'declare class X {}',
  'declare enum X { A }',
  'const enum X { A }',
  'declare namespace X { const a: number; }',
  "import type X from './x.js';",
  "import type { X } from './x.js';",
  "import { type X } from './x.js';",
  "import type * as X from './x.js';",
  "import type X = require('./x.js');",
  'declare global { const X: number; }',
];

test('a merged erased declaration supplies no value in either order', () => {
  for (const declaration of erasedDeclarations) {
    for (const text of [`namespace X {}\n${declaration}`, `${declaration}\nnamespace X {}`]) {
      assert.deepEqual(erased(text), ['X'], text);
    }
  }
});

test('a global augmentation is not a local binding', () => {
  assert.deepEqual(erased('declare global { var appVersion: string | undefined; }\nexport default global;'), []);
  assert.deepEqual(erased('export {};\ndeclare global {}'), []);
  assert.deepEqual(erased('declare global { interface Window {} }\nexport default global;', 'subject.d.ts'), []);
});

test('an ambient namespace stays erased next to a global augmentation', () => {
  const text = 'declare global { var v: string; }\ndeclare namespace Current { const a: number; }\nexport default Current;';
  assert.deepEqual(erased(text), ['Current']);
});

test('a namespace named global is a local binding', () => {
  assert.deepEqual(erased('namespace global {}'), ['global']);
  assert.deepEqual(erased('declare namespace global { const a: number; }'), ['global']);
  assert.deepEqual(erased('namespace global { export const a = 1; }'), []);
  assert.deepEqual(erased('declare global {}\nnamespace global {}'), ['global']);
});

test('a quoted module name is not a local binding', () => {
  assert.deepEqual(erased("declare module 'x' {}"), []);
  assert.deepEqual(erased("declare module 'x' { const a: number; }"), []);
  assert.deepEqual(erased("declare module 'x' { global { const a: number; } }"), []);
});

test('only top-level namespaces are reported', () => {
  assert.deepEqual(erased('namespace A { export namespace B {} export const a = 1; }'), []);
  assert.deepEqual(erased('namespace A {}\nnamespace B { export const b = 1; }\ndeclare namespace C {}'), ['A', 'C']);
});

test('a declaration file supplies no value', () => {
  for (const fileName of ['subject.d.ts', 'subject.d.mts', 'subject.d.cts']) {
    assert.deepEqual(erased('export namespace X { export const a: number; }', fileName), ['X'], fileName);
    assert.deepEqual(erased('namespace X {}\nconst X: number;', fileName), ['X'], fileName);
    assert.equal(hasValue('export namespace X { export const a: number; }', fileName), false, fileName);
  }
});

test('a blank source has no erased names', () => {
  assert.deepEqual(erased(''), []);
  assert.deepEqual(erased('', 'subject.d.ts'), []);
});

test('namespaceHasValue judges one declaration in its ambient context', () => {
  assert.equal(hasValue('namespace A { export namespace B { export const a = 1; } }'), true);
  assert.equal(hasValue('namespace A.B { export const a = 1; }'), true);
  assert.equal(hasValue('declare namespace A { namespace B { const a: number; } }'), false);
  assert.equal(hasValue('declare namespace A.B { const a: number; }'), false);
  assert.equal(hasValue('declare global { namespace B { const a: number; } }'), false);
  assert.equal(hasValue("declare module 'x' { namespace B { const a: number; } }"), false);
  assert.equal(hasValue('declare global { var a: string; }'), false);
  assert.equal(hasValue("module 'x' { export const a = 1; }"), false);
  assert.equal(hasValue('global { var a: string; }'), false);
});

function parseWithoutParents(text: string, fileName = 'subject.ts'): ts.SourceFile {
  return ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest);
}

function erasedWithoutParents(text: string, fileName?: string): string[] {
  return [...erasedNamespaceNames(parseWithoutParents(text, fileName))].sort();
}

function topLevelHasValueWithoutParents(text: string, fileName?: string): boolean {
  const sourceFile = parseWithoutParents(text, fileName);
  const namespace = sourceFile.statements.find(ts.isModuleDeclaration);
  assert.ok(namespace !== undefined);
  return namespaceHasValue(namespace, sourceFile);
}

function hasValueWithoutParents(text: string, fileName?: string): boolean {
  const sourceFile = parseWithoutParents(text, fileName);
  const namespace = innermostNamespace(sourceFile);
  assert.ok(namespace !== undefined);
  return namespaceHasValue(namespace, sourceFile);
}

test('a source without parent links classifies erased and runtime namespaces', () => {
  for (const text of valueless) {
    assert.deepEqual(erasedWithoutParents(text), ['X'], text);
    assert.equal(topLevelHasValueWithoutParents(text), false, text);
  }
  for (const text of concrete) {
    assert.deepEqual(erasedWithoutParents(text), [], text);
    assert.equal(topLevelHasValueWithoutParents(text), true, text);
  }
});

test('a source without parent links merges declarations in either order', () => {
  const merges: [string[], string[]][] = [[valueDeclarations, []], [erasedDeclarations, ['X']]];
  for (const [declarations, expected] of merges) {
    for (const declaration of declarations) {
      for (const text of [`namespace X {}\n${declaration}`, `${declaration}\nnamespace X {}`]) {
        assert.deepEqual(erasedWithoutParents(text), expected, text);
      }
    }
  }
});

test('a declaration file without parent links supplies no value', () => {
  const text = 'export namespace X { export const a: number; }\nnamespace Y.Z { const b: number; }\ndeclare global {}';
  for (const fileName of ['subject.d.ts', 'subject.d.mts', 'subject.d.cts']) {
    assert.deepEqual(erasedWithoutParents(text, fileName), ['X', 'Y'], fileName);
  }
});

test('an empty statement is not a runtime member', () => {
  const texts = [
    'namespace X { ; }',
    'namespace X { export declare class C {}; }',
    'namespace X { export interface T {};; }',
    'namespace X { export const enum E { A }; }',
    'namespace X.Y { ; }',
    'namespace X.Y { export declare class C {}; }',
    'namespace X { export namespace Y.Z { ; }; }',
  ];
  for (const text of texts) {
    assert.deepEqual(erased(text), ['X'], text);
    assert.deepEqual(erasedWithoutParents(text), ['X'], text);
  }
});

test('an empty statement does not hide a value or an executable statement', () => {
  const texts = [
    'namespace X { ; export const a = 1;; }',
    'namespace X { export declare class C {}; export const a = 1; }',
    'namespace X.Y { export const a = 1;; }',
    'namespace X { ; {} }',
    'namespace X { ; if (true); }',
    'namespace X { ; debugger; }',
  ];
  for (const text of texts) {
    assert.deepEqual(erased(text), [], text);
    assert.deepEqual(erasedWithoutParents(text), [], text);
  }
});

test('a declaration file without parent links denies a value to one declaration', () => {
  for (const fileName of ['subject.d.ts', 'subject.d.mts', 'subject.d.cts']) {
    const text = 'export namespace X { export const a: number; }';
    assert.equal(topLevelHasValueWithoutParents(text, fileName), false, fileName);
    assert.equal(hasValueWithoutParents('export declare namespace X { namespace Y { const a: number; } }', fileName), false, fileName);
  }
});

const nestedAmbient = [
  'declare namespace A { namespace B { const a: number; } }',
  'export declare namespace A { namespace B { export const a = 1; } }',
  'declare namespace A { export namespace B { export namespace C { const a: number; } } }',
  'declare namespace A.B { const a: number; }',
  'declare namespace A { namespace B.C { const a: number; } }',
  'declare global { namespace B { const a: number; } }',
  "declare module 'x' { namespace B { const a: number; } }",
  'namespace A { export declare namespace B { namespace C { const a: number; } } }',
];

const nestedValue = [
  'namespace A { export namespace B { export const a = 1; } }',
  'namespace A.B { export const a = 1; }',
  'namespace A { export namespace B.C { export const a = 1; } }',
  'declare namespace Z { const a: number; }\nnamespace A { export namespace B { export const a = 1; } }',
  'namespace A { export declare const z: number; export namespace B { export const a = 1; } }',
];

test('one nested declaration inherits an outer declare with or without parent links', () => {
  for (const text of nestedAmbient) {
    assert.equal(hasValue(text), false, text);
    assert.equal(hasValueWithoutParents(text), false, text);
  }
  for (const text of nestedValue) {
    assert.equal(hasValue(text), true, text);
    assert.equal(hasValueWithoutParents(text), true, text);
  }
});
