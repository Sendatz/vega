import assert from 'node:assert/strict';
import test from 'node:test';
import { suppliesReplacement } from './architecture-export-origins.js';
import { collectSnapshotFacts } from './architecture-facts.js';

function supplies(barrel: string, name = 'modern'): { runtime: boolean; type: boolean } {
  const facts = collectSnapshotFacts(new Map([
    ['src/a.ts', 'export class A {}'],
    ['src/b.ts', barrel],
  ]));
  return {
    runtime: suppliesReplacement(facts, 'src/b.ts', name, false),
    type: suppliesReplacement(facts, 'src/b.ts', name, true),
  };
}

const typeSupplyOnly = { runtime: false, type: true };
const bothSupplies = { runtime: true, type: true };

test('a type-only namespace re-export supplies the namespace only as a type', () => {
  assert.deepEqual(supplies("export type * as modern from './a.js';"), typeSupplyOnly);
});

test('a local export of a type-only namespace import supplies it only as a type', () => {
  for (const text of [
    "import type * as ns from './a.js';\nexport { ns as modern };",
    "export { ns as modern };\nimport type * as ns from './a.js';",
  ]) assert.deepEqual(supplies(text), typeSupplyOnly, text);
  assert.deepEqual(supplies("import type * as modern from './a.js';\nexport { modern };"), typeSupplyOnly);
});

test('each local export of several type-only namespace imports is type-only', () => {
  const text = "import type * as first from './a.js';\nimport type * as second from './a.js';\nexport { first, second };";
  for (const name of ['first', 'second']) assert.deepEqual(supplies(text, name), typeSupplyOnly, name);
});

test('ordinary namespace exports still supply a value and a type', () => {
  for (const text of [
    "export * as modern from './a.js';",
    "import * as ns from './a.js';\nexport { ns as modern };",
    "export { ns as modern };\nimport * as ns from './a.js';",
  ]) assert.deepEqual(supplies(text), bothSupplies, text);
});

test('a remote export is not marked by a type-only namespace import with the same local name', () => {
  assert.deepEqual(supplies("import type * as A from './a.js';\nexport { A as modern } from './a.js';"), bothSupplies);
});

test('a same-named exported value keeps a type-only namespace export available as a value in either order', () => {
  for (const text of [
    "export const modern = 1;\nimport type * as ns from './a.js';\nexport { ns as modern };",
    "import type * as ns from './a.js';\nexport { ns as modern };\nexport const modern = 1;",
  ]) {
    const entry = collectSnapshotFacts(new Map([['src/a.ts', 'export class A {}'], ['src/b.ts', text]]))
      .get('src/b.ts')?.exports.get('modern');
    assert.ok(entry !== undefined, text);
    assert.equal('typeOnly' in entry, false, text);
  }
});
