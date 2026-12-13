import assert from 'node:assert/strict';
import test from 'node:test';
import { bindExport, type ExplicitBinding } from './architecture-export-identity.js';
import { competingOrigin, exportOrigins, suppliesReplacement } from './architecture-export-origins.js';

interface Entry {
  readonly kind: 'local';
  readonly typeOnlyName?: string;
}

interface Module {
  readonly exports?: Array<[string, Entry]>;
  readonly stars?: string[];
  readonly typeOnlyStarIndices?: number[];
  readonly bindings?: Array<[string, ExplicitBinding]>;
}

function graph(modules: Record<string, Module>) {
  return new Map(Object.entries(modules).map(([file, module]) => {
    const facts = {
      exports: new Map(module.exports),
      imports: new Map<string, never>(),
      bindings: new Map<string, ExplicitBinding[]>(),
      stars: module.stars ?? [],
      ...(module.typeOnlyStarIndices === undefined ? {} : { typeOnlyStarIndices: new Set(module.typeOnlyStarIndices) }),
    };
    for (const [name, bound] of module.bindings ?? []) bindExport(facts, name, bound);
    return [file, facts] as const;
  }));
}

const declared: Module = { exports: [['value', { kind: 'local' }]] };

function assertOrigins(facts: ReturnType<typeof graph>, runtime: string[], type: string[], name = 'value') {
  assert.deepEqual(exportOrigins(facts, 'a', name, false), new Set(runtime));
  assert.deepEqual(exportOrigins(facts, 'a', name, true), new Set(type));
}

test('a type-only star supplies a type request alone while an ordinary star supplies both', () => {
  const marked = graph({ a: { stars: ['b'], typeOnlyStarIndices: [0] }, b: declared });
  const ordinary = graph({ a: { stars: ['b'], typeOnlyStarIndices: [] }, b: declared });
  assertOrigins(marked, [], ['b\0local\0value']);
  assertOrigins(ordinary, ['b\0local\0value'], ['b\0local\0value']);
  assert.equal(suppliesReplacement(marked, 'a', 'value', false), false);
  assert.equal(suppliesReplacement(marked, 'a', 'value', true), true);
  assert.equal(suppliesReplacement(ordinary, 'a', 'value', false), true);
});

test('a marked duplicate leaves the ordinary star to the same target, in either order', () => {
  for (const index of [0, 1]) {
    const facts = graph({ a: { stars: ['b', 'b'], typeOnlyStarIndices: [index] }, b: declared });
    assertOrigins(facts, ['b\0local\0value'], ['b\0local\0value']);
  }
});

test('a type-only star does not make a runtime name ambiguous', () => {
  const facts = graph({ a: { stars: ['b', 'c'], typeOnlyStarIndices: [0] }, b: declared, c: declared });
  assertOrigins(facts, ['c\0local\0value'], ['b\0local\0value', 'c\0local\0value']);
  assert.equal(suppliesReplacement(facts, 'a', 'value', false), true);
  assert.equal(suppliesReplacement(facts, 'a', 'value', true), false);
});

test('each request keeps its own origin name behind marked and ordinary stars', () => {
  const facts = graph({
    a: { stars: ['b', 'c'], typeOnlyStarIndices: [0] },
    b: { exports: [['shape', { kind: 'local' }]] },
    c: { exports: [['default', { kind: 'local' }], ['value', { kind: 'local', typeOnlyName: 'Shape' }]] },
  });
  assertOrigins(facts, [], ['b\0local\0shape'], 'shape');
  assertOrigins(facts, ['c\0local\0value'], ['c\0local\0Shape']);
});

test('a skipped star leaves its target open to an ordinary sibling inside a cycle', () => {
  const facts = graph({
    a: { stars: ['b', 'c'], typeOnlyStarIndices: [0] },
    b: declared,
    c: { stars: ['a', 'b'] },
  });
  assertOrigins(facts, ['b\0local\0value'], ['b\0local\0value']);
});

test('a marked star nested below an ordinary star is skipped for runtime requests', () => {
  const facts = graph({
    a: { stars: ['b'] },
    b: { stars: ['a', 'c'], typeOnlyStarIndices: [1] },
    c: declared,
  });
  assertOrigins(facts, [], ['c\0local\0value']);
});

test('all marked stars supply no runtime origin', () => {
  const facts = graph({ a: { stars: ['b', 'c'], typeOnlyStarIndices: [0, 1] }, b: declared, c: declared });
  assertOrigins(facts, [], ['b\0local\0value', 'c\0local\0value']);
});

test('stars without type-only metadata supply both requests', () => {
  const facts = graph({ a: { stars: ['b', 'c'] }, b: declared, c: declared });
  assertOrigins(facts, ['b\0local\0value', 'c\0local\0value'], ['b\0local\0value', 'c\0local\0value']);
});

test('explicit exports, competing bindings and default exclusion take precedence over stars', () => {
  const stars = { stars: ['b', 'c'], typeOnlyStarIndices: [0] };
  const explicit = graph({ a: { ...declared, ...stars }, b: declared, c: declared });
  assertOrigins(explicit, ['a\0local\0value'], ['a\0local\0value']);
  const competing = graph({ a: { ...stars, bindings: [['value', 'first'], ['value', 'second']] }, b: declared, c: declared });
  assertOrigins(competing, [competingOrigin], [competingOrigin]);
  const defaults: Module = { exports: [['default', { kind: 'local' }]] };
  assertOrigins(graph({ a: stars, b: defaults, c: defaults }), [], [], 'default');
});

test('resolving through type-only stars does not mutate the facts', () => {
  const facts = graph({ a: { stars: ['b', 'b'], typeOnlyStarIndices: [0] }, b: declared });
  const before = structuredClone(facts);
  assertOrigins(facts, ['b\0local\0value'], ['b\0local\0value']);
  assert.deepEqual(facts, before);
});
