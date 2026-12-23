import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { mergePolicyPacks, type PolicyPackEntry } from './core/policy-pack.js';
import { computeConfigHash } from './core/trust.js';
import type { PolicyPreset, ResolvedPolicySet } from './types.js';
import { toLandedPolicy } from './cli-landed-policy.js';

const sourceRoot = resolve('/repo');
const trust = ({ packId }: { readonly packId: string }) => packId === 'local';

function entry(packDir: string | undefined, exercise = 'node "${packDir}/run.mjs"'): PolicyPackEntry {
  return {
    source: 'file:local',
    ...(packDir === undefined ? {} : { packDir }),
    sha256: 'a'.repeat(64),
    manifest: {
      id: 'local', name: 'Local', version: 1, scope: 'project',
      verify: {
        drivers: [{ id: 'driver', kind: 'cli', exercise }],
        featureMap: [{ id: 'feature', coveredFiles: ['src/index.ts'], driverId: 'driver' }],
      },
    },
  };
}

function resolved(entries: readonly PolicyPackEntry[]): ResolvedPolicySet {
  return mergePolicyPacks(entries, { policyPreset: 'standard' });
}

function input(tree: string, entries: readonly PolicyPackEntry[], policy = resolved(entries)) {
  return {
    sourceRoot, tree, entries, policy, isTrusted: trust,
    merge: (canonicalEntries: readonly PolicyPackEntry[], preset: ResolvedPolicySet['policyPreset']) =>
      mergePolicyPacks(canonicalEntries, { policyPreset: preset }),
  };
}

test('uses the resolved policy for execution while hashing equivalent temporary checkouts identically', () => {
  const firstTree = '/repo/.svega/M1';
  const secondTree = '/repo/.svega/M2';
  const firstEntry = entry(`${firstTree}/packs/local`);
  const secondEntry = entry(`${secondTree}/packs/local`);
  const firstResolved = resolved([firstEntry]);
  const secondResolved = resolved([secondEntry]);
  const first = toLandedPolicy(input(firstTree, [firstEntry], firstResolved));
  const second = toLandedPolicy(input(secondTree, [secondEntry], secondResolved));

  assert.equal(first.policyDigest, second.policyDigest);
  assert.strictEqual(first.featureMap, firstResolved.verify?.featureMap);
  assert.strictEqual(first.drivers, firstResolved.verify?.drivers);
  assert.strictEqual(second.featureMap, secondResolved.verify?.featureMap);
  assert.strictEqual(first.isTrusted, trust);
  assert.match(first.drivers[0]?.exercise ?? '', /\/repo\/\.svega\/M1\/packs\/local\/run\.mjs/);
  assert.match(second.drivers[0]?.exercise ?? '', /\/repo\/\.svega\/M2\/packs\/local\/run\.mjs/);
  assert.notEqual(first.drivers[0]?.exercise, second.drivers[0]?.exercise);
});

test('changes the digest when policy meaning changes', () => {
  const tree = '/repo/.svega/M1';
  const original = toLandedPolicy(input(tree, [entry(`${tree}/packs/local`)]));
  const changed = toLandedPolicy(input(tree, [entry(`${tree}/packs/local`, 'node changed.mjs')]));

  assert.notEqual(original.policyDigest, changed.policyDigest);
});

test('canonicalizes only pack directories equal to or contained by the tree', () => {
  const tree = join(sourceRoot, '.svega', 'M1');
  const entries = [
    entry(tree),
    entry(join(tree, 'packs', 'local')),
    entry('/repo/.svega/M10/packs/sibling'),
    entry('/external/packs/remote'),
    entry(undefined),
  ];
  const originalEntries = entries.map((pack) => pack.packDir);
  const mergedEntries: PolicyPackEntry[][] = [];
  const base = input(tree, entries);
  const policy = toLandedPolicy({
    ...base,
    merge: (canonicalEntries: readonly PolicyPackEntry[], preset: PolicyPreset) => {
      mergedEntries.push([...canonicalEntries]);
      return mergePolicyPacks(canonicalEntries, { policyPreset: preset });
    },
  });

  assert.equal(policy.policyDigest, computeConfigHash(mergePolicyPacks([
    entry(sourceRoot),
    entry(join(sourceRoot, 'packs', 'local')),
    entry('/repo/.svega/M10/packs/sibling'),
    entry('/external/packs/remote'),
    entry(undefined),
  ], { policyPreset: 'standard' })));
  assert.deepEqual(mergedEntries[0]?.map((pack) => pack.packDir), [
    sourceRoot,
    join(sourceRoot, 'packs', 'local'),
    '/repo/.svega/M10/packs/sibling',
    '/external/packs/remote',
    undefined,
  ]);
  assert.deepEqual(mergedEntries[0]?.[1], {
    ...entries[1], packDir: join(sourceRoot, 'packs', 'local'),
  });
  assert.deepEqual(entries.map((pack) => pack.packDir), originalEntries);
});

test('preserves optional entry metadata and defaults missing verify fields to empty arrays', () => {
  const tree = join(sourceRoot, '.svega', 'M1');
  const metadata = entry(join(tree, 'packs', 'local'));
  const empty = entry(undefined);
  const policy = toLandedPolicy(input(tree, [metadata, empty]));

  assert.deepEqual(policy.featureMap, resolved([metadata, empty]).verify?.featureMap ?? []);
  assert.deepEqual(policy.drivers, resolved([metadata, empty]).verify?.drivers ?? []);
  assert.equal(policy.policyDigest, computeConfigHash(mergePolicyPacks([
    entry(join(sourceRoot, 'packs', 'local')), empty,
  ], { policyPreset: 'standard' })));
  assert.equal(metadata.source, 'file:local');
  assert.equal(metadata.sha256, 'a'.repeat(64));
  assert.equal(metadata.packDir, join(tree, 'packs', 'local'));
  assert.deepEqual(toLandedPolicy(input(tree, [])).featureMap, []);
  assert.deepEqual(toLandedPolicy(input(tree, [])).drivers, []);
});
