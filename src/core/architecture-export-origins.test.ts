import assert from 'node:assert/strict';
import test from 'node:test';
import { bindExport, type ExplicitBinding, type ImportSource } from './architecture-export-identity.js';
import { competingOrigin, exportOrigins, suppliesReplacement } from './architecture-export-origins.js';
import { collectSnapshotFacts } from './architecture-facts.js';

interface Entry {
  readonly kind: 'local' | 'namespace';
  readonly from?: ImportSource;
  readonly local?: string;
  readonly typeOnlyName?: string;
  readonly typeOnly?: true;
}

interface Module {
  readonly exports?: Array<[string, Entry]>;
  readonly imports?: Array<[string, ImportSource]>;
  readonly stars?: string[];
  readonly bindings?: Array<[string, ExplicitBinding]>;
}

function graph(modules: Record<string, Module>) {
  return new Map(Object.entries(modules).map(([file, module]) => {
    const facts = {
      exports: new Map(module.exports),
      imports: new Map(module.imports),
      bindings: new Map<string, ExplicitBinding[]>(),
      stars: module.stars ?? [],
    };
    for (const [name, bound] of module.bindings ?? []) bindExport(facts, name, bound);
    return [file, facts] as const;
  }));
}

const declared: Module = { exports: [['value', { kind: 'local' }]] };

test('a local export and a namespace export originate where they are declared', () => {
  const facts = graph({
    a: { exports: [['value', { kind: 'local', local: 'inner' }], ['space', { kind: 'namespace' }]] },
  });
  assert.deepEqual(exportOrigins(facts, 'a', 'value', false), new Set(['a\0local\0inner']));
  assert.deepEqual(exportOrigins(facts, 'a', 'space', false), new Set(['a\0namespace\0space']));
});

test('an imported local follows its import and an explicit source wins over it', () => {
  const facts = graph({
    a: {
      exports: [
        ['imported', { kind: 'local', local: 'alias' }],
        ['explicit', { kind: 'local', local: 'alias', from: { target: 'c', imported: 'value' } }],
      ],
      imports: [['alias', { target: 'b', imported: 'value' }]],
    },
    b: declared,
    c: declared,
  });
  assert.deepEqual(exportOrigins(facts, 'a', 'imported', false), new Set(['b\0local\0value']));
  assert.deepEqual(exportOrigins(facts, 'a', 'explicit', false), new Set(['c\0local\0value']));
});

test('the type-only name identifies an export in type-only mode alone', () => {
  const facts = graph({
    a: {
      exports: [
        ['default', { kind: 'local', typeOnlyName: 'Shape' }],
        ['value', { kind: 'local', local: 'inner', typeOnlyName: 'Shape' }],
      ],
    },
  });
  assert.deepEqual(exportOrigins(facts, 'a', 'default', true), new Set(['a\0local\0Shape']));
  assert.deepEqual(exportOrigins(facts, 'a', 'default', false), new Set(['a\0local\0default']));
  assert.deepEqual(exportOrigins(facts, 'a', 'value', true), new Set(['a\0local\0inner']));
});

test('competing bindings replace the export origin', () => {
  const facts = graph({
    a: { ...declared, bindings: [['value', 'first'], ['value', 'second']] },
    barrel: { stars: ['a'] },
  });
  assert.equal(competingOrigin, 'competing');
  assert.deepEqual(exportOrigins(facts, 'a', 'value', false), new Set([competingOrigin]));
  assert.deepEqual(exportOrigins(facts, 'barrel', 'value', false), new Set([competingOrigin]));
});

test('two stars reaching one declaration give one origin', () => {
  const reexport: Module = { exports: [['value', { kind: 'local', from: { target: 'd', imported: 'value' } }]] };
  const facts = graph({ a: { stars: ['b', 'c'] }, b: reexport, c: reexport, d: declared });
  assert.deepEqual(exportOrigins(facts, 'a', 'value', false), new Set(['d\0local\0value']));
});

test('two stars reaching different declarations give both origins', () => {
  const facts = graph({ a: { stars: ['b', 'c'] }, b: declared, c: declared });
  assert.deepEqual(exportOrigins(facts, 'a', 'value', false), new Set(['b\0local\0value', 'c\0local\0value']));
});

test('a star does not supply a default export', () => {
  const facts = graph({ a: { stars: ['b'] }, b: { exports: [['default', { kind: 'local' }]] } });
  assert.deepEqual(exportOrigins(facts, 'a', 'default', false), new Set());
});

test('a missing target supplies no origin', () => {
  const facts = graph({
    a: { exports: [['value', { kind: 'local', from: { target: 'gone', imported: 'value' } }]], stars: ['b'] },
    b: { stars: ['gone'] },
  });
  assert.deepEqual(exportOrigins(facts, 'a', 'value', false), new Set());
  assert.deepEqual(exportOrigins(facts, 'a', 'other', false), new Set());
});

test('a star cycle still reaches the declaration outside it', () => {
  const facts = graph({ a: { stars: ['b'] }, b: { stars: ['a', 'c'] }, c: declared });
  assert.deepEqual(exportOrigins(facts, 'a', 'value', false), new Set(['c\0local\0value']));
  assert.deepEqual(exportOrigins(facts, 'a', 'absent', false), new Set());
});

test('a legal identifier with exactly one origin supplies a replacement', () => {
  for (const name of ['value', 'Value9', '$', '_', '$_1', '_value$']) {
    const facts = graph({ a: { exports: [[name, { kind: 'local' }]] } });
    assert.equal(suppliesReplacement(facts, 'a', name, false), true, name);
  }
});

test('an illegal identifier supplies no replacement even when the export exists', () => {
  for (const name of ['', '1value', 'a-b', 'a.b', 'a b', 'value;', 'value\n', 'caf\u00e9']) {
    const facts = graph({ a: { exports: [[name, { kind: 'local' }]] } });
    assert.equal(exportOrigins(facts, 'a', name, false).size, 1, name);
    assert.equal(suppliesReplacement(facts, 'a', name, false), false, name);
  }
});

test('an absent or competing name supplies no replacement', () => {
  const facts = graph({
    a: declared,
    b: { ...declared, bindings: [['value', 'first'], ['value', 'second']] },
    barrel: { stars: ['b'] },
  });
  assert.equal(suppliesReplacement(facts, 'a', 'absent', false), false);
  assert.equal(suppliesReplacement(facts, 'gone', 'value', false), false);
  assert.equal(suppliesReplacement(facts, 'b', 'value', false), false);
  assert.equal(suppliesReplacement(facts, 'barrel', 'value', false), false);
});

test('converging star paths supply a replacement and divergent ones do not', () => {
  const reexport: Module = { exports: [['value', { kind: 'local', from: { target: 'd', imported: 'value' } }]] };
  const converging = graph({ a: { stars: ['b', 'c'] }, b: reexport, c: reexport, d: declared });
  const divergent = graph({ a: { stars: ['b', 'c'] }, b: declared, c: declared });
  assert.equal(suppliesReplacement(converging, 'a', 'value', false), true);
  assert.equal(suppliesReplacement(divergent, 'a', 'value', false), false);
});

test('a type-only alias counts as one declaration in type-only mode alone', () => {
  const from = (imported: string): Module => ({ exports: [['Shape', { kind: 'local', from: { target: 'd', imported } }]] });
  const facts = graph({
    a: { stars: ['b', 'c'] },
    b: from('default'),
    c: from('Shape'),
    d: { exports: [['default', { kind: 'local', typeOnlyName: 'Shape' }], ['Shape', { kind: 'local' }]] },
  });
  assert.equal(suppliesReplacement(facts, 'a', 'Shape', true), true);
  assert.equal(suppliesReplacement(facts, 'a', 'Shape', false), false);
});

const typeDeclared: Module = { exports: [['value', { kind: 'local', typeOnly: true }]] };
const fromD: Entry = { kind: 'local', from: { target: 'd', imported: 'value' } };

function assertTypeRequestAlone(facts: ReturnType<typeof graph>) {
  assert.equal(suppliesReplacement(facts, 'a', 'value', false), false);
  assert.equal(suppliesReplacement(facts, 'a', 'value', true), true);
}

test('a type-only declaration supplies no runtime replacement', () => {
  assertTypeRequestAlone(graph({ a: typeDeclared }));
});

test('a forwarded type-only declaration supplies no runtime replacement', () => {
  assertTypeRequestAlone(graph({ a: { exports: [['value', fromD]] }, d: typeDeclared }));
});

test('a star-reached type-only declaration supplies no runtime replacement', () => {
  assertTypeRequestAlone(graph({ a: { stars: ['d'] }, d: typeDeclared }));
});

test('a type-only forwarding entry hides its runtime source from a runtime request', () => {
  assertTypeRequestAlone(graph({ a: { exports: [['value', { ...fromD, typeOnly: true }]] }, d: declared }));
  assertTypeRequestAlone(graph({
    a: {
      exports: [['value', { kind: 'local', local: 'alias', typeOnly: true }]],
      imports: [['alias', { target: 'd', imported: 'value' }]],
    },
    d: declared,
  }));
});

test('an explicit type-only export shadows a star value', () => {
  assertTypeRequestAlone(graph({ a: { ...typeDeclared, stars: ['d'] }, d: declared }));
});

test('competing bindings still win over a type-only mark', () => {
  const facts = graph({ a: { ...typeDeclared, bindings: [['value', 'first'], ['value', 'second']] } });
  assert.deepEqual(exportOrigins(facts, 'a', 'value', false), new Set([competingOrigin]));
});

test('an unmarked forwarded export supplies both kinds of replacement', () => {
  const facts = graph({ a: { exports: [['value', fromD]] }, d: declared });
  assert.equal(suppliesReplacement(facts, 'a', 'value', false), true);
  assert.equal(suppliesReplacement(facts, 'a', 'value', true), true);
});

function assertImportRoute(importStatement: string, exportStatement: string, name: string, runtime: boolean) {
  const facts = collectSnapshotFacts(new Map([
    ['a.ts', 'export default class Legacy {}\nexport class modern {}'],
    ['b.ts', `${importStatement}\n${exportStatement}`],
    ['c.ts', "export * from './b';"],
  ]));
  for (const file of ['b.ts', 'c.ts']) {
    assert.equal(suppliesReplacement(facts, file, name, false), runtime, file);
    assert.equal(suppliesReplacement(facts, file, name, true), true, file);
  }
}

test('a type-only import clause re-exported under a local alias supplies no runtime replacement', () => {
  assertImportRoute("import type { modern as local } from './a';", 'export { local as renamed };', 'renamed', false);
});

test('an inline type import alias supplies no runtime replacement', () => {
  assertImportRoute("import { type modern as local } from './a';", 'export { local as renamed };', 'renamed', false);
});

test('a default type import aliased on export supplies no runtime replacement', () => {
  assertImportRoute("import type Local from './a';", 'export { Local as renamed };', 'renamed', false);
});

test('a default type import exported by name supplies no runtime replacement', () => {
  assertImportRoute("import type Local from './a';", 'export { Local };', 'Local', false);
});

test('a regular class import supplies both kinds of replacement', () => {
  assertImportRoute("import { modern as local } from './a';", 'export { local as renamed };', 'renamed', true);
});

test('a type-only explicit source supplies no runtime replacement', () => {
  assertTypeRequestAlone(graph({
    a: { exports: [['value', { kind: 'local', from: { target: 'd', imported: 'value', typeOnly: true } }]] },
    d: declared,
  }));
});

test('a type-only import route leaves a runtime star route to the same origin', () => {
  const facts = collectSnapshotFacts(new Map([
    ['a.ts', 'export class modern {}'],
    ['b.ts', "import type { modern as local } from './a';\nexport { local as modern };"],
    ['c.ts', "export * from './b';\nexport * from './a';"],
  ]));
  assert.deepEqual(exportOrigins(facts, 'c.ts', 'modern', false), new Set(['a.ts\0local\0modern']));
  assert.equal(suppliesReplacement(facts, 'c.ts', 'modern', false), true);
  assert.equal(suppliesReplacement(facts, 'c.ts', 'modern', true), true);
});
