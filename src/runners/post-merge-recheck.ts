import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { selectMappedFeatures } from '../core/feature-map.js';
import { execGit } from '../core/git.js';
import type { PackOrigin, ResolvedVerifyPackConfig } from '../types.js';
import { withCandidate, type Candidate } from './candidate.js';
import { runFeatureDrivers, type FeatureDriverEvidence } from './feature-driver.js';
import { canonicalValue, planFeature, type PlannedFeature } from './verified-candidate.js';

export interface LandedPolicy {
  readonly featureMap: NonNullable<ResolvedVerifyPackConfig['featureMap']>;
  readonly drivers: NonNullable<ResolvedVerifyPackConfig['drivers']>;
  readonly isTrusted: (origin: PackOrigin) => boolean;
  readonly policyDigest: string;
}

export interface LandedRecheck {
  readonly status: 'passed' | 'regressed' | 'not-proven';
  readonly reasons: readonly string[];
  readonly selected: readonly string[];
  readonly regressed: readonly string[];
  readonly unproven: readonly string[];
  readonly unscoped: boolean;
  readonly policyDigest?: string;
}

export interface LandedRecheckOptions {
  readonly repoRoot: string;
  readonly cacheRoot: string;
  readonly mergeCommitSha: string;
  readonly changedFileCount: number | undefined;
  readonly loadPolicy: (tree: string) => Promise<LandedPolicy>;
}

function unreadable(reason: string): LandedRecheck {
  return { status: 'not-proven', reasons: [reason], selected: [], regressed: [], unproven: [], unscoped: true };
}

function isRegression(evidence: FeatureDriverEvidence, { requirement }: PlannedFeature): boolean {
  return evidence.steps.exercise?.exitCode === 1
    || (evidence.observed !== undefined && canonicalValue(evidence.observed) !== requirement.expected);
}

async function scopeReasons(
  candidate: Candidate, policy: LandedPolicy, changedFileCount: number | undefined,
): Promise<readonly string[]> {
  const required = policy.featureMap.filter((entry) => entry.required === true);
  if (required.length === 0) return ['No required feature map is defined at the merged commit.'];
  const { repoRoot, baseSha, candidateSha, changedPaths } = candidate;
  const files = (await execGit(repoRoot, ['diff', '--name-only', '-z', '-M', '--no-ext-diff', baseSha, candidateSha, '--']))
    .split('\0').filter(Boolean).length;
  const reasons: string[] = [];
  if (changedPaths.length === 0) reasons.push('The merge commit changes no paths against its first parent.');
  if (changedFileCount === undefined || files < changedFileCount) {
    reasons.push(`The first-parent diff (${files} files) does not account for the pull request (${changedFileCount ?? 'unknown'} files).`);
  }
  const uncovered = changedPaths.filter((path) => selectMappedFeatures([path], required).length === 0);
  if (uncovered.length > 0) reasons.push(`No required feature covers: ${uncovered.join(', ')}`);
  return reasons;
}

async function evaluate(candidate: Candidate, options: LandedRecheckOptions, cacheRoot: string): Promise<LandedRecheck> {
  const policy = await options.loadPolicy(candidate.repoRoot);
  const reasons = [...await scopeReasons(candidate, policy, options.changedFileCount)];
  const unscoped = reasons.length > 0;
  const selected = policy.featureMap
    .filter((entry) => entry.required === true && selectMappedFeatures(candidate.changedPaths, [entry]).length > 0);
  const planned: PlannedFeature[] = [];
  const unproven = new Set<string>();
  const regressed = new Set<string>();
  for (const entry of selected) {
    const plan = planFeature(entry, {
      ...policy, repoRoot: candidate.repoRoot, cacheRoot, baseSha: candidate.baseSha, headSha: candidate.headSha,
      trunkSha: candidate.trunkSha, ownerId: '', verifierId: '', bug: false,
    });
    if (typeof plan === 'string') {
      reasons.push(plan);
      unproven.add(entry.id);
    } else planned.push(plan);
  }
  const drivers = [...new Set(planned.map(({ driver }) => driver))];
  const report = await runFeatureDrivers({
    repoRoot: candidate.repoRoot, baseSha: candidate.baseSha, headSha: candidate.candidateSha, cacheRoot,
    featureMap: planned.map(({ entry }) => entry), drivers,
    authorization: { trust: 'trusted', approvedDriverIds: drivers.map(({ id }) => id) },
  });
  for (const plan of planned) {
    const { featureId } = plan.requirement;
    const evidence = report.features.find((feature) => feature.featureId === featureId);
    if (evidence?.status === 'pass') continue;
    reasons.push(`${featureId}: ${evidence?.reasons.join(' ') ?? 'The feature was not run.'}`);
    (evidence !== undefined && isRegression(evidence, plan) ? regressed : unproven).add(featureId);
  }
  const status = regressed.size > 0 ? 'regressed' : reasons.length > 0 ? 'not-proven' : 'passed';
  return {
    status, reasons, selected: selected.map(({ id }) => id), regressed: [...regressed], unproven: [...unproven], unscoped,
    policyDigest: policy.policyDigest,
  };
}

export async function recheckLandedFeatures(options: LandedRecheckOptions): Promise<LandedRecheck> {
  const { repoRoot, mergeCommitSha } = options;
  const commit = (revision: string) => execGit(repoRoot, ['rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`])
    .then((output) => output.trim(), () => undefined);
  if (await commit(mergeCommitSha) === undefined) {
    return unreadable(`Merge commit ${mergeCommitSha} is not present locally. Fetch it and run again.`);
  }
  const parent = await commit(`${mergeCommitSha}^1`);
  if (parent === undefined) return unreadable(`The first parent of ${mergeCommitSha} is not present locally.`);
  await mkdir(options.cacheRoot, { recursive: true, mode: 0o700 });
  const disposable = await mkdtemp(join(options.cacheRoot, 'run-'));
  try {
    return await withCandidate(
      { repoRoot, cacheRoot: disposable, baseSha: parent, headSha: mergeCommitSha, trunkSha: parent, materialize: true },
      (candidate) => evaluate(candidate, options, join(disposable, 'drivers')),
    );
  } catch (error) {
    return unreadable(error instanceof Error ? error.message : String(error));
  } finally {
    await rm(disposable, { recursive: true, force: true });
  }
}
