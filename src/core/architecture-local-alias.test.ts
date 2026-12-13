import assert from 'node:assert/strict';
import test from 'node:test';
import { suppliesReplacement } from './architecture-export-origins.js';
import { collectSnapshotFacts } from './architecture-facts.js';

const declarationForms = ['type Local = number;', 'interface Local { value: string }'] as const;

function supplies(barrel: string, name = 'modern'): { runtime: boolean; type: boolean } {
  const facts = collectSnapshotFacts(new Map([
    ['src/modern.ts', 'export class Local {}\nexport class modern {}'],
    ['src/barrel.ts', barrel],
  ]));
  return {
    runtime: suppliesReplacement(facts, 'src/barrel.ts', name, false),
    type: suppliesReplacement(facts, 'src/barrel.ts', name, true),
  };
}

const typeSupplyOnly = { runtime: false, type: true };
const bothSupplies = { runtime: true, type: true };

function assertBothOrders(declaration: string, statement: string, expected: typeof bothSupplies, name?: string): void {
  for (const text of [`${declaration}\n${statement}`, `${statement}\n${declaration}`]) {
    assert.deepEqual(supplies(text, name), expected, text);
  }
}

test('a local interface or type alias exported by name supplies only a type', () => {
  for (const form of declarationForms) {
    assertBothOrders(form, 'export { Local as modern };', typeSupplyOnly);
    assertBothOrders(form, 'export { Local };', typeSupplyOnly, 'Local');
  }
});

test('a local interface or type alias exported as default supplies only a type', () => {
  for (const form of declarationForms) {
    assertBothOrders(form, 'export { Local as default };', typeSupplyOnly, 'default');
  }
});

test('a local class exported as default supplies a value and a type', () => {
  assertBothOrders('class Local {}', 'export { Local as default };', bothSupplies, 'default');
});

test('repeated local type declarations still supply only a type', () => {
  for (const declarations of [
    'interface Local { a: string }\ninterface Local { b: string }',
    'type Local = number;\ntype Local = string;',
  ]) assertBothOrders(declarations, 'export { Local as modern };', typeSupplyOnly);
});

test('a local value sharing the type name still supplies a value', () => {
  for (const form of declarationForms) {
    for (const value of ['const Local = 1;', 'function Local() {}', 'class Local {}', "import { Local } from './modern.js';"]) {
      assertBothOrders(`${form}\n${value}`, 'export { Local as modern };', bothSupplies);
    }
  }
});

test('a re-export from another module ignores a same-named local type', () => {
  for (const form of declarationForms) {
    assertBothOrders(form, "export { Local as modern } from './modern.js';", bothSupplies);
    assertBothOrders(form, "export { Local } from './modern.js';", bothSupplies, 'Local');
  }
});

test('an earlier exported value keeps the type-only marker off a later local type export', () => {
  for (const form of declarationForms) {
    const text = `${form}\nexport const modern = 1;\nexport { Local as modern };`;
    const entry = collectSnapshotFacts(new Map([['src/barrel.ts', text]])).get('src/barrel.ts')?.exports.get('modern');
    assert.ok(entry !== undefined, text);
    assert.equal('typeOnly' in entry, false, text);
  }
});

test('a normal local value exported by name supplies a value and a type', () => {
  for (const value of ['const Local = 1;', 'function Local() {}', 'class Local {}']) {
    assertBothOrders(value, 'export { Local as modern };', bothSupplies);
  }
});

test('local type names are not carried from one file to the next', () => {
  const facts = collectSnapshotFacts(new Map([
    ['src/first.ts', 'type Local = number;\nexport { Local as modern };'],
    ['src/second.ts', 'const Local = 1;\nexport { Local as modern };'],
  ]));
  assert.equal(suppliesReplacement(facts, 'src/first.ts', 'modern', false), false);
  assert.equal(suppliesReplacement(facts, 'src/second.ts', 'modern', false), true);
});
