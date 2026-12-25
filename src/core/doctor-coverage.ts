import { normalizeFeaturePath, selectMappedFeatures } from './feature-map.js';
import { diagnoseFeaturePlan, type FeaturePlanOptions } from './feature-plan.js';

type Entry = FeaturePlanOptions['featureMap'][number];

export interface FeatureCoverageFinding {
  readonly path: string;
  readonly featureId?: string;
  readonly reason: string;
}

function isText(value: string | undefined): boolean {
  return value !== undefined && value.trim() !== '';
}

function uniqueChangedPaths(changedPaths: readonly string[]): readonly (readonly [string, string | undefined])[] {
  const seen = new Set<string>();
  const paths: (readonly [string, string | undefined])[] = [];
  for (const raw of changedPaths) {
    const normalized = normalizeFeaturePath(raw);
    const path = normalized.ok ? normalized.path : raw;
    if (seen.has(path)) continue;
    seen.add(path);
    paths.push([path, normalized.ok ? normalized.path : undefined]);
  }
  return paths;
}

function duplicateIds(featureMap: readonly Entry[]): ReadonlySet<string> {
  const counts = new Map<string, number>();
  for (const entry of featureMap) counts.set(entry.id, (counts.get(entry.id) ?? 0) + 1);
  return new Set([...counts].filter(([, count]) => count > 1).map(([id]) => id));
}

function featureGapReason(entry: Entry, options: FeaturePlanOptions): string | undefined {
  if (!isText(entry.scenario)) return 'Feature has no named scenario.';
  const planned = diagnoseFeaturePlan(entry, options);
  if ('need' in planned) return `A valid trusted verification plan needs ${planned.need}.`;
  if (!isText(planned.driver.exercise)) return 'Feature driver has no exercise.';
  return undefined;
}

export function diagnoseFeatureCoverage(
  changedPaths: readonly string[],
  options: FeaturePlanOptions,
): readonly FeatureCoverageFinding[] {
  const findings: FeatureCoverageFinding[] = [];
  const seenFindings = new Set<string>();
  const paths = uniqueChangedPaths(changedPaths);
  const duplicates = duplicateIds(options.featureMap);
  for (const [path, normalized] of paths) {
    if (normalized === undefined) {
      findings.push({ path, reason: 'Changed path is not a valid repository-relative path.' });
      continue;
    }
    const mapped = options.featureMap.filter((entry) => selectMappedFeatures([normalized], [entry]).length > 0);
    if (mapped.length === 0) {
      findings.push({ path, reason: 'No mapped feature covers this changed path.' });
      continue;
    }
    for (const entry of mapped) {
      const reason = duplicates.has(entry.id)
        ? 'Feature identifier is duplicated.'
        : featureGapReason(entry, options);
      if (reason !== undefined) {
        const key = JSON.stringify([path, entry.id]);
        if (seenFindings.has(key)) continue;
        seenFindings.add(key);
        findings.push({ path, featureId: entry.id, reason });
      }
    }
  }
  return findings;
}
