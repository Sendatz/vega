import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { selectMappedFeatures } from '../core/feature-map.js';
import { resolveCommit } from '../core/verdict-ledger.js';
import type { FeatureMapEntry } from '../types.js';
import type { FeatureDriverOptions } from './feature-driver-types.js';
import { changedPathsWithPreviousNames } from './feature-paths.js';
import { isInside } from './generic.js';
import { canonicalPath } from './verify.js';

interface FeatureScope {
  readonly root: string;
  readonly cache: string;
  readonly headMatches: boolean;
  readonly selected: readonly FeatureMapEntry[];
  readonly summary: {
    readonly baseSha: string;
    readonly headSha: string;
    readonly changedPaths: readonly string[];
    readonly uncoveredPaths: readonly string[];
    readonly requiredFeatureIds: readonly string[];
  };
}

export async function resolveFeatureScope(
  options: Pick<FeatureDriverOptions, 'repoRoot' | 'cacheRoot' | 'baseSha' | 'headSha' | 'featureMap'>,
): Promise<FeatureScope> {
  const [root, cache] = await Promise.all([realpath(options.repoRoot), canonicalPath(resolve(options.cacheRoot))]);
  if (isInside(root, cache)) throw new Error('Feature driver cache must be outside the target worktree.');
  const [baseSha, headSha, checkedOut] = await Promise.all([
    resolveCommit(root, options.baseSha), resolveCommit(root, options.headSha), resolveCommit(root, 'HEAD'),
  ]);
  const changedPaths = await changedPathsWithPreviousNames(root, baseSha, headSha);
  const selected = selectMappedFeatures(changedPaths, options.featureMap);
  const uncoveredPaths = changedPaths.filter((path) => selectMappedFeatures([path], options.featureMap).length === 0);
  const requiredFeatureIds = selected.filter((entry) => entry.required === true).map((entry) => entry.id);
  return {
    root, cache, headMatches: checkedOut === headSha, selected,
    summary: { baseSha, headSha, changedPaths, uncoveredPaths, requiredFeatureIds },
  };
}
