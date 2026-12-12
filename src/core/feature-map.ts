import type { FeatureMapEntry } from '../types.js';
import { normalizeRepoRelativePath } from './model-catalog.js';

export function normalizeFeaturePath(raw: string): ReturnType<typeof normalizeRepoRelativePath> {
  const normalized = normalizeRepoRelativePath(raw);
  if (normalized.ok && /^[A-Za-z]:/.test(normalized.path)) {
    return { ok: false, reason: 'Drive-letter paths are not allowed.' };
  }
  return normalized;
}

function normalizedRepoPath(raw: string): string | undefined {
  const normalized = normalizeFeaturePath(raw);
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
      if (changedPath === coveredPath || changedPath.startsWith(coveredPath + '/')) return true;
    }
    return false;
  }));
}
