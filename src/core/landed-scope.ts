import type { FeatureMapEntry } from '../types.js';
import { selectMappedFeatures } from './feature-map.js';

export interface LandedScopeInput {
  readonly changedPaths: readonly string[];
  readonly firstParentFileCount: number;
  readonly changedFileCount: number | undefined;
  readonly featureMap: readonly FeatureMapEntry[];
}

export interface LandedScope {
  readonly selected: readonly FeatureMapEntry[];
  readonly reasons: readonly string[];
}

function validFileCount(count: number): boolean {
  return Number.isSafeInteger(count) && count >= 0;
}

export function selectLandedScope(input: LandedScopeInput): LandedScope {
  const { changedPaths, firstParentFileCount, changedFileCount, featureMap } = input;
  const required = featureMap.filter((entry) => entry.required === true);
  if (required.length === 0) return { selected: [], reasons: ['No required feature map is defined at the merged commit.'] };

  const reasons: string[] = [];
  if (changedPaths.length === 0) reasons.push('The merge commit changes no paths against its first parent.');
  if (changedFileCount === undefined || !validFileCount(changedFileCount) || !validFileCount(firstParentFileCount)
    || firstParentFileCount < changedFileCount || (firstParentFileCount === 0 && changedPaths.length > 0)) {
    reasons.push(`The first-parent diff (${firstParentFileCount} files) does not account for the pull request (${changedFileCount ?? 'unknown'} files).`);
  }

  const selected = selectMappedFeatures(changedPaths, required);
  const uncovered = [...new Set(changedPaths)].filter((path) => selectMappedFeatures([path], selected).length === 0);
  if (uncovered.length > 0) reasons.push(`No required feature covers: ${uncovered.join(', ')}`);
  return { selected, reasons };
}
