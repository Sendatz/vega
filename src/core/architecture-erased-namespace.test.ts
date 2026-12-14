import assert from 'node:assert/strict';
import test from 'node:test';
import { suppliesReplacement } from './architecture-export-origins.js';
import { collectSnapshotFacts } from './architecture-facts.js';

function supplies(text: string, name = 'Current', file = 'src/b.ts'): { runtime: boolean; type: boolean } {
  const facts = collectSnapshotFacts(new Map([['src/a.ts', 'export const Current = 1;'], [file, text]]));
  return {
    runtime: suppliesReplacement(facts, file, name, false),
    type: suppliesReplacement(facts, file, name, true),
  };
}

const typeSupplyOnly = { runtime: false, type: true };
const bothSupplies = { runtime: true, type: true };

const erasedBodies = [
  '',
  'export interface Info { name: string }',
  'export type Name = string; interface Info {}',
  'export namespace Inner { export interface Info {} }',
  'export namespace Inner { export namespace Deeper {} }',
  'declare const value: number;',
  'export declare function run(): void; export declare class Item {} export declare enum Kind { A }',
  'export declare namespace Inner { const value: number; }',
  'export function run(): void;',
  'export const enum Kind { A }',
  "import Alias = Outer.Info; export type Name = Alias;",
  'interface Info {} export { Info };',
];

const valueBodies = [
  'export const value = 1;',
  'const hidden = 1;',
  'export let value: number;',
  'export var value = 1;',
  'export function run() {}',
  'export class Item {}',
  'export enum Kind { A }',
  'run();',
  'export import value = Outer.value;',
  'export namespace Inner { export const value = 1; }',
  'export interface Info {} export const value = 1;',
  'export const value = 1; export interface Info {}',
];

test('an empty exported namespace is erased', () => {
  assert.deepEqual(supplies('export namespace Current {}'), typeSupplyOnly);
});

test('an exported namespace with only erased members supplies only a type', () => {
  for (const body of erasedBodies) {
    const text = `export namespace Current { ${body} }`;
    assert.deepEqual(supplies(text), typeSupplyOnly, text);
  }
});

test('an exported namespace with a concrete member supplies a value and a type', () => {
  for (const body of valueBodies) {
    const text = `export namespace Current { ${body} }`;
    assert.deepEqual(supplies(text), bothSupplies, text);
  }
});

test('dotted and ambient namespaces follow their runtime members', () => {
  for (const text of [
    'export namespace Current.Inner { export interface Info {} }',
    'export declare namespace Current { const value: number; }',
    'export declare namespace Current.Inner { class Item {} }',
  ]) assert.deepEqual(supplies(text), typeSupplyOnly, text);
  assert.deepEqual(supplies('export namespace Current.Inner { export const value = 1; }'), bothSupplies);
  assert.deepEqual(supplies('export namespace Current { export const value: number; }', 'Current', 'src/b.d.ts'), typeSupplyOnly);
});

test('a value merged with an erased namespace keeps the value in either order', () => {
  const erased = 'export namespace Current { export interface Info {} }';
  for (const value of [
    'export class Current {}',
    'export function Current() {}',
    'export enum Current { A }',
    'export const Current = 1;',
    'export namespace Current { export const value = 1; }',
  ]) {
    for (const text of [`${value}\n${erased}`, `${erased}\n${value}`]) assert.deepEqual(supplies(text), bothSupplies, text);
  }
});

const localExports: readonly (readonly [string, string])[] = [
  ['export { Current };', 'Current'],
  ['export { Current as modern };', 'modern'],
  ['export default Current;', 'default'],
];

test('a local export of an erased namespace supplies only a type', () => {
  for (const declaration of [
    'namespace Current { export interface Info {} }',
    'declare namespace Current { const value: number; }',
    'namespace Current {}\nnamespace Current { export type Name = string }',
    'interface Current {}\nnamespace Current { export type Name = string }',
    'function scope() { var Current = 1; }\nnamespace Current {}',
    'namespace Outer { export const Current = 1; }\nnamespace Current {}',
  ]) {
    for (const [statement, name] of localExports) {
      for (const text of [`${declaration}\n${statement}`, `${statement}\n${declaration}`]) {
        assert.deepEqual(supplies(text, name), typeSupplyOnly, text);
      }
    }
  }
});

test('a local export keeps the value of a namespace or of what it merges with', () => {
  for (const declaration of [
    'namespace Current { export const value = 1; }',
    'namespace Current {}\nnamespace Current { export const value = 1; }',
    'namespace Current { export const value = 1; }\nnamespace Current {}',
    'class Current {}\nnamespace Current {}',
    'namespace Current {}\nclass Current {}',
    'namespace Current {}\nfunction Current() {}',
    'const Current = 1;\nnamespace Current {}',
    'if (true) { var Current = 1; }\nnamespace Current {}',
    "import { Current } from './a.js';\nnamespace Current {}",
  ]) {
    for (const [statement, name] of localExports) {
      const text = `${declaration}\n${statement}`;
      assert.deepEqual(supplies(text, name), bothSupplies, text);
    }
  }
});

test('a remote re-export is not marked by a local erased namespace with the same name', () => {
  const text = "namespace Current {}\nexport { Current as modern } from './a.js';";
  assert.deepEqual(supplies(text, 'modern'), bothSupplies);
});

const erasedNamespace = 'export namespace Current { export interface Info {} }';

for (const value of [
  'export declare class Current {}',
  'export declare function Current(): number;',
  'export declare const Current: number;',
]) {
  for (const text of [`${value}\n${erasedNamespace}`, `${erasedNamespace}\n${value}`]) {
    test(`an ambient declaration merged with an erased namespace supplies only a type: ${text}`, () => {
      const facts = collectSnapshotFacts(new Map([
        ['src/b.ts', text], ['src/barrel.ts', "export { Current as Replacement } from './b.js';"],
      ]));
      for (const [file, name] of [['src/b.ts', 'Current'], ['src/barrel.ts', 'Replacement']] as const) {
        assert.equal(suppliesReplacement(facts, file, name, false), false);
        assert.equal(suppliesReplacement(facts, file, name, true), true);
      }
    });
  }
}

for (const declaration of [
  "import type { Current } from './a.js';",
  "import { type Current } from './a.js';",
]) {
  test(`a default export of an erased namespace beside a type-only import supplies only a type: ${declaration}`, () => {
    const facts = collectSnapshotFacts(new Map([
      ['src/a.ts', 'export class Current {}'],
      ['src/b.ts', `${declaration}\nnamespace Current { export interface Info {} }\nexport default Current;`],
      ['src/barrel.ts', "export { default as Replacement } from './b.js';"],
    ]));
    for (const [file, name] of [['src/b.ts', 'default'], ['src/barrel.ts', 'Replacement']] as const) {
      assert.equal(suppliesReplacement(facts, file, name, false), false);
      assert.equal(suppliesReplacement(facts, file, name, true), true);
    }
  });
}

function assertDirectAndBarrel(file: string, specifier: string, text: string, name: string, runtime: boolean): void {
  const facts = collectSnapshotFacts(new Map([
    [file, text], ['src/barrel.ts', `export { ${name} as Replacement } from '${specifier}';`],
  ]));
  for (const [target, exported] of [[file, name], ['src/barrel.ts', 'Replacement']] as const) {
    assert.equal(suppliesReplacement(facts, target, exported, false), runtime, `${target} runtime: ${text}`);
    assert.equal(suppliesReplacement(facts, target, exported, true), true, `${target} type: ${text}`);
  }
}

test('no declaration in a declaration file gives an erased namespace a value', () => {
  for (const [file, specifier] of [
    ['src/b.d.ts', './b.js'], ['src/b.d.mts', './b.mjs'], ['src/b.d.cts', './b.cjs'],
  ] as const) {
    for (const value of [
      'export class Current {}',
      'export function Current(): number;',
      'export const Current: number;',
      'export enum Current { A }',
      'export const enum Current { A }',
    ]) {
      for (const text of [`${value}\n${erasedNamespace}`, `${erasedNamespace}\n${value}`]) {
        assertDirectAndBarrel(file, specifier, text, 'Current', false);
      }
    }
  }
});

test('a const enum merged with an erased namespace supplies only a type', () => {
  const namespace = 'namespace Current { export interface Info {} }';
  const value = 'const enum Current { A }';
  for (const pair of [[value, namespace], [namespace, value]]) {
    assertDirectAndBarrel('src/b.ts', './b.js', pair.map((part) => `export ${part}`).join('\n'), 'Current', false);
    for (const [statement, name] of localExports) {
      assertDirectAndBarrel('src/b.ts', './b.js', [...pair, statement].join('\n'), name, false);
    }
  }
});

test('a concrete declaration merged with an erased namespace keeps its value', () => {
  const namespace = 'namespace Current { export interface Info {} }';
  for (const value of [
    'function Current(a: string): void;\nfunction Current(a: unknown) {}',
    'enum Current { A }',
    'class Current {}',
    'const Current = 1;',
  ]) {
    const exported = value.split('\n').map((line) => `export ${line}`).join('\n');
    for (const text of [`${exported}\nexport ${namespace}`, `export ${namespace}\n${exported}`]) {
      assertDirectAndBarrel('src/b.ts', './b.js', text, 'Current', true);
    }
    for (const text of [`${value}\n${namespace}`, `${namespace}\n${value}`]) {
      for (const [statement, name] of localExports) {
        assertDirectAndBarrel('src/b.ts', './b.js', `${text}\n${statement}`, name, true);
      }
    }
  }
});

test('an empty exported namespace beside other runtime exports stays erased', () => {
  const text = 'export const a = 1;\nexport namespace E {}';
  assertDirectAndBarrel('src/b.ts', './b.js', text, 'E', false);
  assertDirectAndBarrel('src/b.ts', './b.js', text, 'a', true);
});

const augmentation = 'declare global { var appVersion: string | undefined; }';

for (const statement of ['export default global;', 'export default globalThis;']) {
  test(`a global augmentation does not erase the value of: ${statement}`, () => {
    for (const text of [statement, `${augmentation}\n${statement}`, `${statement}\n${augmentation}`]) {
      assertDirectAndBarrel('src/b.ts', './b.js', text, 'default', true);
    }
  });
}

test('an ambient local namespace named global supplies only a type', () => {
  const namespace = 'declare namespace global { const value: number; }';
  const statement = 'export default global;';
  for (const text of [`${namespace}\n${statement}`, `${statement}\n${namespace}`]) {
    assertDirectAndBarrel('src/b.ts', './b.js', text, 'default', false);
  }
});

test('a global augmentation beside an ambient namespace named global does not give it a value', () => {
  const namespace = 'declare namespace global { const value: number; }';
  for (const pair of [[augmentation, namespace], [namespace, augmentation]]) {
    assertDirectAndBarrel('src/b.ts', './b.js', [...pair, 'export default global;'].join('\n'), 'default', false);
  }
});
