import { isAbsolute, relative, sep } from 'node:path';
import { pathApiFor } from './core/path-flavor.js';
import type { PolicyPackEntry } from './core/policy-pack.js';
import { computeConfigHash } from './core/trust.js';
import type { PolicyPreset, ResolvedPolicySet } from './types.js';
import type { LandedPolicy } from './runners/post-merge-recheck.js';

function canonicalPackDir(sourceRoot: string, tree: string, packDir: string): string {
  const suffix = relative(tree, packDir);
  if (suffix === '') return sourceRoot;
  if (suffix === '..' || suffix.startsWith(`..${sep}`) || isAbsolute(suffix)) return packDir;
  return pathApiFor(sourceRoot).join(sourceRoot, ...suffix.split(sep));
}

export function toLandedPolicy(input: {
  readonly sourceRoot: string;
  readonly tree: string;
  readonly entries: readonly PolicyPackEntry[];
  readonly policy: ResolvedPolicySet;
  readonly isTrusted: LandedPolicy['isTrusted'];
  readonly merge: (entries: readonly PolicyPackEntry[], preset: PolicyPreset) => ResolvedPolicySet;
}): LandedPolicy {
  const canonicalEntries = input.entries.map((entry) => entry.packDir === undefined
    ? entry
    : { ...entry, packDir: canonicalPackDir(input.sourceRoot, input.tree, entry.packDir) });
  return {
    featureMap: input.policy.verify?.featureMap ?? [],
    drivers: input.policy.verify?.drivers ?? [],
    isTrusted: input.isTrusted,
    policyDigest: computeConfigHash(input.merge(canonicalEntries, input.policy.policyPreset)),
  };
}
