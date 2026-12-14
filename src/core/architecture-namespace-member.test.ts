import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';
import { namespaceMemberKind } from './architecture-namespace-member.js';

type Kind = ReturnType<typeof namespaceMemberKind>;

function assertKind(
  expected: Kind | readonly [declaration: Kind, assignment: Kind], text: string, path = 'Root.Info', fileName = 'subject.ts',
): void {
  const [declaration, assignment] = typeof expected === 'string' ? [expected] : expected;
  for (const setParentNodes of [true, false]) {
    const sourceFile = ts.createSourceFile(
      fileName, `${text}\nimport Current = ${path};`, ts.ScriptTarget.Latest, setParentNodes);
    const current = sourceFile.statements.at(-1);
    assert.ok(current !== undefined && ts.isImportEqualsDeclaration(current));
    assert.ok(!ts.isExternalModuleReference(current.moduleReference));
    assert.equal(namespaceMemberKind(sourceFile, current.moduleReference), declaration, `${path} in ${text}`);
    if (assignment !== undefined) {
      assert.equal(namespaceMemberKind(sourceFile, current.moduleReference, 'assignment'), assignment, `assign ${path} in ${text}`);
    }
  }
}

function assertMembers(expected: Kind, members: readonly string[]): void {
  for (const member of members) assertKind(expected, `namespace Root { ${member} }`);
}

test('a member without emitted value is erased', () => {
  assertMembers('erased', [
    'export interface Info {}',
    'export type Info = string;',
    'export declare class Info {}',
    'export declare const Info: number;',
    'export declare function Info(): void;',
    'export declare namespace Info { const a: number; }',
    'export const enum Info { A }',
    'export function Info(): void;',
    'export namespace Info {}',
    'export namespace Info { export type T = string; }',
    'export import type Info = Other.Thing;',
  ]);
});

test('a concrete member supplies a value', () => {
  assertMembers('value', [
    'export class Info {}',
    'export abstract class Info {}',
    'export function Info() {}',
    'export function Info(a: string): void; export function Info() {}',
    'export const Info = 1;',
    'export let Info: number;',
    'export var Info = 1;',
    'export const { a: Info } = source;',
    'export const [, Info] = source;',
    'export enum Info { A }',
    'export namespace Info { export const a = 1; }',
  ]);
});

test('a runtime definition of the selected name wins a merge', () => {
  assertMembers('value', [
    'export interface Info {} export const Info = 1;',
    'export class Info {} export interface Info {}',
    'export interface Info {} export namespace Info { export const a = 1; }',
  ]);
  assertKind('value', 'namespace Root { export interface Info {} }\nnamespace Root { export class Info {} }');
  assertKind('value', 'declare namespace Root { class Info {} }\nnamespace Root { export class Info {} }');
});

test('a sibling value does not supply the selected member', () => {
  assertMembers('erased', ['export interface Info {} export class Other {}']);
  assertKind('erased', 'namespace Root { export interface Info {} }\nnamespace Root { export class Other {} }');
});

test('dotted and explicit namespaces resolve alike', () => {
  const path = 'Root.Deep.Info';
  assertKind('value', 'namespace Root.Deep { export class Info {} }', path);
  assertKind('erased', 'namespace Root.Deep { export interface Info {} }', path);
  assertKind('value', 'namespace Root { export namespace Deep { export class Info {} } }', path);
  assertKind('erased', 'namespace Root { export namespace Deep { export interface Info {} } }', path);
  assertKind('value', 'namespace Root.Deep { export interface Info {} }\nnamespace Root { export namespace Deep { export class Info {} } }', path);
  assertKind('erased', 'declare namespace Root.Deep { class Info {} }', path);
});

test('ambient declarations and declaration files are erased', () => {
  assertKind('erased', 'declare namespace Root { class Info {} }');
  assertKind('erased', 'export declare namespace Root { const Info: number; }');
  assertKind('erased', 'declare namespace Root { namespace Deep { enum Info { A } } }', 'Root.Deep.Info');
  assertKind('erased', 'namespace Root { export class Info {} }', 'Root.Info', 'subject.d.ts');
  assertKind('unknown', 'declare namespace Root { class Info {} export {}; }');
});

test('an alias can assign an ambient value even when its declaration emits nothing', () => {
  assertKind(['erased', 'value'], 'declare namespace Intl { class DateTimeFormat {} }', 'Intl.DateTimeFormat');
  for (const member of ['const Info: number;', 'function Info(): void;', 'enum Info { A }', 'namespace Info { class T {} }']) {
    assertKind(['erased', 'value'], `declare namespace Root { ${member} }`);
  }
  assertKind(['erased', 'erased'], 'declare namespace Root { class Info {} }', 'Root.Info', 'subject.d.ts');
});

test('assignment follows ambient aliases and selects only the named member across merges', () => {
  const alias = 'declare namespace Root { export import Info = A.T; }';
  const shape = 'declare namespace A { interface T {} }';
  assertKind(['erased', 'value'], `${shape} declare namespace A { const T: number; } ${alias}`);
  assertKind(['erased', 'erased'], `${shape} declare namespace A { class Other {} } ${alias}`);
  for (const member of ['type T = number;', 'const enum T { A }', 'namespace T { interface Shape {} }']) {
    assertKind(['erased', 'erased'], `declare namespace A { ${member} } ${alias}`);
  }
  assertKind(['unknown', 'unknown'], `declare namespace A { class T {} } declare namespace Root { namespace A {} } ${alias}`);
  assertKind(['unknown', 'unknown'], alias);
});

test('assigning a namespace follows its exported aliases to values and types', () => {
  const source = 'declare namespace Source { class C {} interface Shape {} }';
  const ambient = `${source}
    declare namespace Root {
      namespace X { export import Alias = Source.C; }
      namespace Y { export import Alias = Source.Shape; }
    }`;
  assertKind(['erased', 'value'], ambient, 'Root.X');
  assertKind(['erased', 'erased'], ambient, 'Root.Y');
  assertKind(['erased', 'erased'], ambient, 'Root.X', 'subject.d.ts');
  assertKind(['unknown', 'value'], `${source} namespace Root.Info { export import Alias = Source.C; }`);
});

test('assigning a namespace keeps cyclic and unresolved exported aliases unknown', () => {
  for (const target of ['Root.Info', 'Missing.C']) {
    assertKind(['erased', 'unknown'], `declare namespace Root.Info { export import Alias = ${target}; }`);
  }
});

test('missing, hidden, external and unqualified paths are unknown', () => {
  assertMembers('unknown', ['', 'export class Other {}', 'class Info {}', 'interface Info {}', 'namespace Info { export const a = 1; }']);
  assertKind('unknown', 'namespace Root { namespace Deep { export class Info {} } }', 'Root.Deep.Info');
  assertKind('unknown', 'namespace Root { export class Info {} }', 'Missing.Info');
  assertKind('unknown', 'namespace Root { export class Info {} }', 'Root');
  assertKind('unknown', 'namespace Root { export class Info {} }', 'Root.Info.a');
  assertKind('unknown', "import * as Root from './root.js';");
  assertKind('unknown', 'class Root { static Info = 1; }');
  assertKind('unknown', 'namespace Outer { export namespace Root { export class Info {} } }');
});

test('unrelated nested names do not shadow the root of a qualified reference', () => {
  assertKind('erased', 'namespace Root { export interface Info {} }\nnamespace Outer { namespace Root { export class Info {} } }');
  const other = 'namespace Other { export enum Root { A } }';
  assertKind('value', `namespace Root { export class Info {} }\n${other}`);
  assertKind('erased', `namespace Root { export interface Info {} }\n${other}`);
  assertKind('value', 'namespace Root.Root { export class Info {} }', 'Root.Root.Info');
});

test('only a visible declaration shadows an alias target in a merged namespace', () => {
  const source = 'namespace A { export class T {} }';
  const alias = 'namespace Root { export import Info = A.T; }';
  const nested = 'namespace A { export interface T {} }';
  assertKind('unknown', `${source} namespace Root { export ${nested} } ${alias}`);
  assertKind('value', `${source} namespace Root { ${nested} } ${alias}`);
});

test('ambient namespaces keep imports private and global augmentations supply no local members', () => {
  const source = 'namespace A { export class T {} }';
  assertKind('unknown', `${source} declare namespace Root { const Other: number; import Info = A.T; }`);
  assertKind('erased', `${source} declare namespace Root { const Other: number; export import Info = A.T; }`);
  assertKind('unknown', 'export {}; namespace global { export class Other {} } declare global { interface Info {} }', 'global.Info');
  assertKind('erased', 'declare namespace global { interface Info {} }', 'global.Info');
});

test('an unresolved exported alias survives a merge with a type in either order', () => {
  const source = "import * as A from './external.js';";
  const alias = 'namespace Root { export import Info = A.T; }';
  const shape = 'namespace Root { export interface Info {} }';
  assertKind('unknown', `${source} ${shape} ${alias}`);
  assertKind('unknown', `${source} ${alias} ${shape}`);
  assertKind('value', `namespace A { export const T = 1; } ${shape} ${alias}`);
  assertKind('value', `${source} namespace Root { export class Info {} } ${alias}`);
});

test('local aliases are followed to their target', () => {
  const other = 'namespace Other { export class Concrete {} export interface Shape {} export namespace Sub { export class Info {} } }\n';
  assertKind('value', `${other}namespace Root { export import Info = Other.Concrete; }`);
  assertKind('erased', `${other}namespace Root { export import Info = Other.Shape; }`);
  assertKind('value', `${other}namespace Root { export import Deep = Other.Sub; }`, 'Root.Deep.Info');
  assertKind('value', `${other}import Root = Other.Sub;`);
});

test('an alias whose target cannot be established is unknown', () => {
  assertMembers('unknown', [
    'export import Info = External.Thing;',
    "export import Info = require('./thing.js');",
    'export import Info = Root.Info;',
  ]);
  assertKind('unknown', "import Other = require('./other.js');\nnamespace Root { export import Info = Other.Thing; }");
  assertKind('unknown', 'namespace Other { export class T {} }\nnamespace Root { export namespace Other { export interface T {} } export import Info = Other.T; }');
});

test('a declared alias preserves the exports of its target without emitting a value', () => {
  for (const target of ['A', 'A.B']) {
    const source = `namespace ${target} { class Hidden {} export class Visible {} }
      declare namespace Root { export import Sub = ${target}; }`;
    assertKind('unknown', source, 'Root.Sub.Hidden');
    assertKind('erased', source, 'Root.Sub.Visible');
  }
});

test('an exported import assigns declared value symbols, including through a local alias', () => {
  for (const member of ['class T {}', 'const T: number;', 'function T(): void;', 'enum T { One }']) {
    const source = `declare namespace A { ${member} }`;
    const alias = 'namespace Root { export import Info = A.T; }';
    assertKind('erased', source, 'A.T');
    assertKind('erased', `${source} declare ${alias}`);
    assertKind('value', `${source} ${alias}`);
    const chain = 'namespace B { export import T = A.T; } namespace Root { export import Info = B.T; }';
    assertKind('value', `${source} ${chain}`);
    assertKind('value', `${source} declare ${chain}`);
  }
});

test('an exported import of a declared type or const enum stays erased', () => {
  for (const member of ['interface T {}', 'type T = number;', 'const enum T { One }']) {
    const source = `declare namespace A { ${member} }`;
    assertKind('erased', `${source} namespace Root { export import Info = A.T; }`);
    assertKind('erased', `${source} namespace B { export import T = A.T; } namespace Root { export import Info = B.T; }`);
  }
});

test('assigning a declared namespace does not assign its individual members', () => {
  const alias = 'namespace Root { export import Info = A; }';
  const source = `declare namespace A { function T(): void; } ${alias}`;
  assertKind('value', source);
  assertKind('erased', source, 'Root.Info.T');
  assertKind('erased', `declare namespace A { interface T {} } ${alias}`);
});
