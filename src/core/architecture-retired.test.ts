import assert from 'node:assert/strict';
import test from 'node:test';
import type { ImportSource } from './architecture-export-identity.js';
import type { ArchitecturePolicy, RetiredExport } from './architecture-policy.js';
import { createRetiredLookup } from './architecture-retired.js';

function retire(module: string, name: string): RetiredExport {
  return { module, export: name, replacement: `${name}V2` };
}

function policyOf(roots: Record<string, string>, retired: RetiredExport[]): ArchitecturePolicy {
  return { modules: Object.entries(roots).map(([id, root]) => ({ id, root, allow: [] })), retired };
}

function file(exports: Array<[string, ImportSource?]> = [], stars: string[] = []) {
  return { exports: new Map(exports.map(([name, from]) => [name, from === undefined ? {} : { from }])), stars };
}

function from(target: string, imported: string): ImportSource {
  return { target, imported };
}

const roots = { app: 'src/app', barrel: 'src/barrel', leaf: 'src/leaf' };

test('a missing chain falls back to the direct target', () => {
  const entry = retire('leaf', 'old');
  const lookup = createRetiredLookup(policyOf(roots, [entry]), new Map());

  assert.equal(lookup('src/app/a.ts', 'src/leaf/index.ts', 'old'), entry);
});

test('the deepest nested root owns a site', () => {
  const outer = retire('outer', 'old');
  const inner = retire('inner', 'old');
  const policy = policyOf({ app: 'src/app', outer: 'src/lib', inner: 'src/lib/inner' }, [outer, inner]);
  const lookup = createRetiredLookup(policy, new Map());

  assert.equal(lookup('src/app/a.ts', 'src/lib/inner/index.ts', 'old'), inner);
  assert.equal(lookup('src/app/a.ts', 'src/lib/index.ts', 'old'), outer);
});

test('an explicit alias is matched by the name at each site', () => {
  const entry = retire('leaf', 'old');
  const facts = new Map([
    ['src/barrel/index.ts', file([['renamed', from('src/leaf/index.ts', 'old')]])],
    ['src/leaf/index.ts', file([['old']])],
  ]);
  const lookup = createRetiredLookup(policyOf(roots, [entry]), facts);

  assert.equal(lookup('src/app/a.ts', 'src/barrel/index.ts', 'renamed'), entry);
});

test('the first retired site wins when both barrel and leaf are retired', () => {
  const barrel = retire('barrel', 'old');
  const leaf = retire('leaf', 'old');
  const facts = new Map([
    ['src/barrel/index.ts', file([], ['src/leaf/index.ts'])],
    ['src/leaf/index.ts', file([['old']])],
  ]);
  const lookup = createRetiredLookup(policyOf(roots, [leaf, barrel]), facts);

  assert.equal(lookup('src/app/a.ts', 'src/barrel/index.ts', 'old'), barrel);
});

test('the importing module is skipped and a later leaf still matches', () => {
  const barrel = retire('barrel', 'old');
  const leaf = retire('leaf', 'old');
  const facts = new Map([
    ['src/barrel/index.ts', file([['old', from('src/leaf/index.ts', 'old')]])],
    ['src/leaf/index.ts', file([['old']])],
  ]);
  const lookup = createRetiredLookup(policyOf(roots, [barrel, leaf]), facts);

  assert.equal(lookup('src/barrel/use.ts', 'src/barrel/index.ts', 'old'), leaf);
  assert.equal(lookup('src/leaf/use.ts', 'src/leaf/index.ts', 'old'), undefined);
});

test('an unowned importer matches and an unowned site is skipped', () => {
  const entry = retire('leaf', 'old');
  const facts = new Map([
    ['scripts/barrel.ts', file([['old', from('src/leaf/index.ts', 'old')]])],
    ['src/leaf/index.ts', file([['old']])],
  ]);
  const lookup = createRetiredLookup(policyOf(roots, [entry]), facts);

  assert.equal(lookup('scripts/run.ts', 'scripts/barrel.ts', 'old'), entry);
  assert.equal(lookup('scripts/run.ts', 'scripts/other.ts', 'old'), undefined);
});

test('a cycle falls back to the direct target only', () => {
  const entry = retire('leaf', 'old');
  const facts = new Map([
    ['src/barrel/index.ts', file([['old', from('src/leaf/index.ts', 'old')]])],
    ['src/leaf/index.ts', file([['old', from('src/barrel/index.ts', 'old')]])],
  ]);
  const lookup = createRetiredLookup(policyOf(roots, [entry]), facts);

  assert.equal(lookup('src/app/a.ts', 'src/leaf/index.ts', 'old'), entry);
  assert.equal(lookup('src/app/a.ts', 'src/barrel/index.ts', 'old'), undefined);
});

test('an unknown name matches nothing', () => {
  const facts = new Map([['src/leaf/index.ts', file([['old']])]]);
  const lookup = createRetiredLookup(policyOf(roots, [retire('leaf', 'old')]), facts);

  assert.equal(lookup('src/app/a.ts', 'src/leaf/index.ts', 'missing'), undefined);
});

test('lookup leaves the policy and facts unchanged', () => {
  const policy = policyOf(roots, [retire('leaf', 'old')]);
  const facts = new Map([
    ['src/barrel/index.ts', file([], ['src/leaf/index.ts'])],
    ['src/leaf/index.ts', file([['old']])],
  ]);
  const before = structuredClone({ policy, facts });

  createRetiredLookup(policy, facts)('src/app/a.ts', 'src/barrel/index.ts', 'old');

  assert.deepEqual({ policy, facts }, before);
});
