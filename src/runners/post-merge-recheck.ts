import { mkdtemp, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { planFeature, type FeaturePlanOptions, type PlannedFeature } from '../core/feature-plan.js';
import { execGit } from '../core/git.js';
import { selectLandedScope } from '../core/landed-scope.js';
import type { LandedFeatureScope } from '../core/post-merge-watch.js';
import type { Candidate } from './candidate.js';
import { runFeatureDrivers, type FeatureDriverEvidence } from './feature-driver.js';
import { withLandedCandidate } from './landed-candidate.js';
import { landedOutcome } from './landed-outcome.js';

export interface LandedPolicy extends Omit<FeaturePlanOptions, 'bug'> {
  readonly policyDigest: string;
}

export interface LandedRecheck extends LandedFeatureScope {
  readonly reasons: readonly string[];
  readonly policyDigest?: string;
}

export interface LandedRecheckOptions {
  readonly repoRoot: string;
  readonly cacheRoot: string;
  readonly mergeCommitSha: string;
  readonly changedFileCount: number | undefined;
  readonly loadPolicy: (tree: string) => Promise<LandedPolicy>;
}

async function exercise(candidate: Candidate, plans: readonly PlannedFeature[]): Promise<readonly FeatureDriverEvidence[]> {
  if (plans.length === 0) return [];
  const { repoRoot, baseSha, candidateSha } = candidate;
  const drivers = [...new Set(plans.map(({ driver }) => driver))];
  const cacheRoot = await mkdtemp(join(dirname(repoRoot), 'landed-drivers-'));
  try {
    const report = await runFeatureDrivers({
      repoRoot, cacheRoot, baseSha, headSha: candidateSha,
      featureMap: plans.map(({ entry }) => entry), drivers,
      authorization: { trust: 'trusted', approvedDriverIds: drivers.map(({ id }) => id) },
    });
    return report.features;
  } finally {
    await rm(cacheRoot, { recursive: true, force: true });
  }
}

async function evaluate(candidate: Candidate, options: LandedRecheckOptions): Promise<LandedRecheck> {
  const { repoRoot, baseSha, candidateSha, changedPaths } = candidate;
  const policy = await options.loadPolicy(repoRoot);
  const files = await execGit(repoRoot, [
    'diff', '--name-only', '-z', '-M', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', baseSha, candidateSha, '--',
  ]);
  const scope = selectLandedScope({
    changedPaths, firstParentFileCount: files.split('\0').filter(Boolean).length,
    changedFileCount: options.changedFileCount, featureMap: policy.featureMap,
  });
  const reasons = [...scope.reasons];
  const regressed = new Set<string>();
  const unproven = new Set<string>();
  const plans: PlannedFeature[] = [];
  const selected = new Set(scope.selected);
  for (const entry of policy.featureMap) {
    if (!selected.has(entry)) continue;
    const plan = planFeature(entry, { ...policy, bug: false });
    if (typeof plan === 'string') {
      reasons.push(plan);
      unproven.add(entry.id);
    } else plans.push(plan);
  }
  const evidence = await exercise(candidate, plans);
  for (const plan of plans) {
    const outcome = landedOutcome(plan, evidence);
    reasons.push(...outcome.reasons);
    if (outcome.status === 'regressed') regressed.add(plan.entry.id);
    if (outcome.status === 'not-proven') unproven.add(plan.entry.id);
  }
  return {
    status: regressed.size > 0 ? 'regressed' : reasons.length > 0 ? 'not-proven' : 'passed',
    reasons, selected: scope.selected.map(({ id }) => id), regressed: [...regressed], unproven: [...unproven],
    unscoped: scope.reasons.length > 0, policyDigest: policy.policyDigest,
  };
}

export async function recheckLandedFeatures(options: LandedRecheckOptions): Promise<LandedRecheck> {
  try {
    return await withLandedCandidate(options, (candidate) => evaluate(candidate, options));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { status: 'not-proven', reasons: [reason], selected: [], regressed: [], unproven: [], unscoped: true };
  }
}
