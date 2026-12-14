import { join, resolve } from 'node:path';
import type { PlannedFeature } from '../core/feature-plan.js';
import type { FeatureRecord } from '../core/feature-receipt.js';
import type { Candidate } from './candidate.js';
import type { FeatureDriverEvidence, FeatureDriverReport } from './driver-evidence.js';
import { featureRecord } from './driver-record.js';
import type { FeatureDriverOptions } from './feature-driver-types.js';

type Run = (options: FeatureDriverOptions) => Promise<FeatureDriverReport>;
type Observation = { readonly records: readonly FeatureRecord[] } | { readonly reasons: readonly string[] };

function driverOptions(candidate: Candidate, features: readonly PlannedFeature[], cacheRoot: string): FeatureDriverOptions {
  const drivers = new Map(features.map(({ driver }) => [driver.id, driver]));
  return {
    repoRoot: candidate.repoRoot, baseSha: candidate.trunkSha, headSha: candidate.candidateSha,
    cacheRoot: join(resolve(cacheRoot), 'runs'),
    featureMap: features.map(({ entry }) => entry),
    drivers: [...drivers.values()],
    authorization: { trust: 'trusted', approvedDriverIds: [...drivers.keys()] },
  };
}

async function recordsFor(
  features: readonly PlannedFeature[], report: FeatureDriverReport, operation: 'change' | 'baseline',
): Promise<Observation> {
  const expectedStatus = operation === 'change' ? 'pass' : 'fail';
  const remaining = new Map<string, FeatureDriverEvidence>();
  const reasons: string[] = [];
  for (const evidence of report.features) {
    const { featureId, status, reproduced } = evidence;
    if (remaining.has(featureId)) reasons.push(`${featureId}: Duplicate evidence.`);
    remaining.set(featureId, evidence);
    if (status !== expectedStatus || (operation === 'baseline' && reproduced !== true)) {
      const fallback = operation === 'change' ? 'Change did not pass.' : 'Baseline did not reproduce the failure.';
      reasons.push(`${featureId}: ${evidence.reasons.join(' ') || fallback}`);
    }
  }

  const matches = [];
  for (const planned of features) {
    const { featureId } = planned.requirement;
    const evidence = remaining.get(featureId);
    if (evidence === undefined) reasons.push(`${featureId}: Feature was not run.`);
    else matches.push({ evidence, planned });
    remaining.delete(featureId);
  }
  for (const id of remaining.keys()) reasons.push(`${id}: Unexpected evidence.`);
  if (reasons.length > 0) return { reasons };
  if (report.status !== expectedStatus) {
    return { reasons: [`Expected ${operation} report status ${expectedStatus}, received ${report.status}.`] };
  }

  const records: FeatureRecord[] = [];
  for (const { evidence, planned } of matches) {
    try {
      records.push(await featureRecord(evidence, planned));
    } catch (error) {
      reasons.push(`${evidence.featureId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return reasons.length > 0 ? { reasons } : { records };
}

export async function observeCandidate(
  candidate: Candidate, features: readonly PlannedFeature[], cacheRoot: string, change: Run, baseline: Run,
): Promise<Observation> {
  const after = await recordsFor(features, await change(driverOptions(candidate, features, cacheRoot)), 'change');
  if ('reasons' in after) return after;
  const bugs = features.filter(({ requirement }) => requirement.bug !== undefined);
  if (bugs.length === 0) return after;
  const before = await recordsFor(bugs, await baseline(driverOptions(candidate, bugs, cacheRoot)), 'baseline');
  if ('reasons' in before) return before;
  const failures = new Map(before.records.map((record) => [record.featureId, record]));
  return {
    records: after.records.map((record) => {
      const failed = failures.get(record.featureId);
      return failed === undefined ? record : { ...record, before: { ...failed, failureReason: failed.observed } };
    }),
  };
}
