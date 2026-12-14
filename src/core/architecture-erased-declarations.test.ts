import assert from 'node:assert/strict';
import test from 'node:test';
import { suppliesReplacement } from './architecture-export-origins.js';
import { collectSnapshotFacts } from './architecture-facts.js';

const barrels: readonly (readonly [string, (name: string) => string, string])[] = [
  ['a named barrel', (name) => `export { ${name} } from`, ''],
  ['an aliasing barrel', (name) => `export { ${name} as Replacement } from`, 'Replacement'],
  ['a default barrel', (name) => `export { ${name} as default } from`, 'default'],
];

function assertSupplies(text: string, name: string, runtime: boolean, file = 'src/b.ts', specifier = './b.js'): void {
  const sources = new Map([['src/a.ts', 'export class Current {}'], [file, text]]);
  const routes: [string, string][] = [[file, name]];
  for (const [index, [, statement, exported]] of barrels.entries()) {
    const barrel = `src/barrel${index}.ts`;
    sources.set(barrel, `${statement(name)} '${specifier}';`);
    routes.push([barrel, exported === '' ? name : exported]);
  }
  if (name !== 'default') {
    sources.set('src/star.ts', `export * from '${specifier}';`);
    routes.push(['src/star.ts', name]);
  }
  const facts = collectSnapshotFacts(sources);
  for (const [target, exported] of routes) {
    assert.equal(suppliesReplacement(facts, target, exported, false), runtime, `${target} runtime: ${text}`);
    assert.equal(suppliesReplacement(facts, target, exported, true), true, `${target} type: ${text}`);
  }
}

const localExports: readonly (readonly [string, string])[] = [
  ['export { Current };', 'Current'],
  ['export { Current as modern };', 'modern'],
  ['export { Current as default };', 'default'],
  ['export default Current;', 'default'],
];

function assertLocalRoutes(declaration: string, runtime: boolean, file?: string, specifier?: string): void {
  for (const [statement, name] of localExports) {
    for (const text of [`${declaration}\n${statement}`, `${statement}\n${declaration}`]) {
      assertSupplies(text, name, runtime, file, specifier);
    }
  }
}

const declarationFiles = [['src/b.d.ts', './b.js'], ['src/b.d.mts', './b.mjs'], ['src/b.d.cts', './b.cjs']] as const;

const ambientDeclarations = [
  'declare class Current {}',
  'declare abstract class Current {}',
  'declare function Current(): number;',
  'declare const Current: number;',
  'declare let Current: number;',
  'declare var Current: number;',
  'declare enum Current { A }',
  'declare const enum Current { A }',
  'const enum Current { A }',
];

test('an exported ambient declaration or const enum supplies only a type', () => {
  for (const declaration of ambientDeclarations) {
    assertSupplies(`export ${declaration}`, 'Current', false);
    assertLocalRoutes(declaration, false);
  }
});

test('a declaration in a declaration file supplies only a type', () => {
  for (const [file, specifier] of declarationFiles) {
    for (const declaration of [
      'class Current {}',
      'function Current(): number;',
      'const Current: number;',
      'enum Current { A }',
      'const enum Current { A }',
    ]) {
      assertSupplies(`export ${declaration}`, 'Current', false, file, specifier);
      assertLocalRoutes(declaration, false, file, specifier);
    }
  }
});

test('a default declaration in a declaration file supplies only a type', () => {
  for (const [file, specifier] of declarationFiles) {
    for (const text of [
      'export default class Current {}',
      'export default class {}',
      'export default function Current(): number;',
      'export default function (): number;',
    ]) assertSupplies(text, 'default', false, file, specifier);
  }
});

test('an emitted declaration supplies a value and a type', () => {
  for (const declaration of [
    'class Current {}',
    'enum Current { A }',
    'function Current() {}',
    'const Current = 1;',
    'let Current: number;',
  ]) {
    assertSupplies(`export ${declaration}`, 'Current', true);
    assertLocalRoutes(declaration, true);
  }
});

test('a default export of an emitted declaration supplies a value and a type', () => {
  for (const text of ['export default class {}', 'export default function () {}', 'export default class Current {}']) {
    assertSupplies(text, 'default', true);
  }
});

test('a concrete declaration merged with an erased one keeps its value in either order', () => {
  for (const [erased, concrete] of [
    ['declare class Current {}', 'namespace Current { export const value = 1; }'],
    ['declare function Current(): void;', 'namespace Current { export const value = 1; }'],
    ['declare namespace Current { const value: number; }', 'class Current {}'],
    ['declare namespace Current { const value: number; }', 'function Current() {}'],
    ['declare var Current: number;', 'var Current = 1;'],
    ['const enum Current { A }', 'namespace Current { export const value = 1; }'],
    ['declare const Current: number;', 'if (true) { var Current = 1; }'],
  ] as const) {
    for (const text of [`${erased}\n${concrete}`, `${concrete}\n${erased}`]) assertLocalRoutes(text, true);
  }
});

test('a function overload with its implementation supplies a value and a type', () => {
  const signature = 'function Current(a: string): void;';
  const implementation = 'function Current(a: unknown) {}';
  for (const pair of [[signature, implementation], [implementation, signature]]) {
    assertSupplies(pair.map((part) => `export ${part}`).join('\n'), 'Current', true);
    assertSupplies(pair.map((part) => `export default ${part}`).join('\n'), 'default', true);
    assertLocalRoutes(pair.join('\n'), true);
  }
  assertSupplies(
    'export default function (a: string): void;\nexport default function (a: unknown) {}', 'default', true,
  );
});

test('an imported binding or a re-export is not erased because a local declaration shares its name', () => {
  for (const [text, name] of [
    ["import { Current } from './a.js';\ndeclare class Current {}\nexport { Current };", 'Current'],
    ["import { Current } from './a.js';\ndeclare class Current {}\nexport default Current;", 'default'],
    ["declare class Current {}\nexport { Current as modern } from './a.js';", 'modern'],
    ["declare const Current: number;\nexport * as Current from './a.js';", 'Current'],
  ] as const) assertSupplies(text, name, true);
});
