import type { FeatureMapEntry } from '../types.js';
import { matchesCoveredFilePath, normalizeRepoRelativePath } from './model-catalog.js';

function normalizedRepoPath(raw: string): string | undefined {
  const normalized = normalizeRepoRelativePath(raw);
  return normalized.ok ? normalized.path : undefined;
}

export function selectMappedFeatures(
  changedPaths: readonly string[],
  featureMap: readonly FeatureMapEntry[],
): readonly FeatureMapEntry[] {
  const changed = new Set(changedPaths.map(normalizedRepoPath).filter((path) => path !== undefined));
  if (changed.size === 0) return [];
  return featureMap.filter((entry) => entry.coveredFiles.some((covered) => {
    const coveredPath = normalizedRepoPath(covered);
    if (coveredPath === undefined) return false;
    for (const changedPath of changed) {
      if (matchesCoveredFilePath(coveredPath, changedPath)) return true;
    }
    return false;
  }));
}
