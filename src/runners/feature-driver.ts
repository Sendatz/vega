import { mkdir, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { blocked, type FeatureDriverEvidence, type FeatureDriverReport } from './driver-evidence.js';
import type { FeatureDriverOptions } from './feature-driver-types.js';
import { runFeature } from './feature-run.js';
import { resolveFeatureScope } from './feature-scope.js';
import { selectFeatureDriver } from './feature-selection.js';

export type { FeatureDriverEvidence, FeatureDriverReport, FeatureDriverSteps } from './driver-evidence.js';
export type { FeatureDriverArtifact, FeatureDriverAuthorization, FeatureDriverOptions } from './feature-driver-types.js';
export { changedPathsWithPreviousNames } from './feature-paths.js';
export type { FeatureDriverStep } from './service-outcome.js';

async function evaluate(options: FeatureDriverOptions, operation: 'change' | 'baseline'): Promise<FeatureDriverReport> {
  const { root, cache, selected, summary, headMatches } = await resolveFeatureScope(options);
  if (selected.length === 0) return { ...summary, status: 'none', features: [] };

  await mkdir(cache, { recursive: true, mode: 0o700 });
  const runDir = await mkdtemp(join(cache, 'feature-driver-'));
  const { baseSha, headSha } = summary;
  const features: FeatureDriverEvidence[] = [];
  for (const entry of selected) {
    const selection = selectFeatureDriver(entry, options, operation, headMatches);
    if (!selection.ok) {
      features.push(blocked(entry, selection.reason));
      continue;
    }
    features.push(await runFeature({
      repoRoot: root, runDir, baseSha, headSha, operation, entry, driver: selection.driver, oracle: selection.oracle,
      ...(options.readinessClock === undefined ? {} : { readinessClock: options.readinessClock }),
    }));
  }
  const status = features.every((feature) => feature.status === 'pass') ? 'pass' : 'fail';
  return { ...summary, status, runDir, features };
}

export async function runFeatureDrivers(options: FeatureDriverOptions): Promise<FeatureDriverReport> {
  return evaluate(options, 'change');
}

export async function runFeatureBaseline(options: FeatureDriverOptions): Promise<FeatureDriverReport> {
  return evaluate(options, 'baseline');
}
