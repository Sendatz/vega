import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { selectMappedFeatures } from '../core/feature-map.js';
import type { FeatureArtifactBytes, FeatureRecord, FeatureRequirement } from '../core/feature-receipt.js';
import type { PackOrigin, ResolvedVerifyPackConfig } from '../types.js';
import { withCandidate, type Candidate, type CandidateInput } from './candidate.js';
import {
  changedPathsWithPreviousNames, runFeatureDrivers, type FeatureDriverEvidence, type FeatureDriverOptions,
} from './feature-driver.js';

export interface VerifiedCandidateOptions extends CandidateInput {
  readonly ownerId: string;
  readonly verifierId: string;
  readonly signingKey?: string;
  readonly policyDigest: string;
  readonly featureMap: NonNullable<ResolvedVerifyPackConfig['featureMap']>;
  readonly drivers: NonNullable<ResolvedVerifyPackConfig['drivers']>;
  readonly isTrusted: (origin: PackOrigin) => boolean;
  readonly bug: boolean;
}

export interface VerifiedCandidateResult {
  readonly valid: boolean;
  readonly reasons: readonly string[];
  readonly candidateTreeSha: string;
  readonly requiredFeatures: readonly string[];
  readonly coveredFeatures: readonly string[];
  readonly uncoveredPaths: readonly string[];
  readonly receiptPath?: string;
}

type Entry = VerifiedCandidateOptions['featureMap'][number];
type Driver = VerifiedCandidateOptions['drivers'][number];

interface PlannedFeature {
  readonly entry: Entry;
  readonly driver: Driver;
  readonly requirement: FeatureRequirement;
}

interface Plan {
  readonly features: readonly PlannedFeature[];
  readonly requiredFeatures: readonly string[];
  readonly uncoveredPaths: readonly string[];
  readonly reasons: readonly string[];
}

interface Outcome {
  readonly reasons: readonly string[];
  readonly receiptPath?: string;
}

function isText(value: string | undefined): boolean {
  return value !== undefined && value.trim() !== '';
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function canonicalValue(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) => (isRecord(entry)
    ? Object.fromEntries(Object.keys(entry).sort().map((key) => [key, entry[key]]))
    : entry));
}

function canonicalJson(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  try {
    return canonicalValue(JSON.parse(raw) as unknown);
  } catch {
    return undefined;
  }
}

function planFeature(entry: Entry, options: VerifiedCandidateOptions): PlannedFeature | string {
  const { id, driverId, scenario } = entry;
  if (!isText(id) || !isText(driverId) || (scenario !== undefined && !isText(scenario))) {
    return `Feature "${id}" has a blank id, driver id, or scenario.`;
  }
  if (!options.isTrusted(entry.origin)) return `Feature ${id} comes from a pack that is not trusted.`;
  const [driver, ...others] = options.drivers.filter((candidate) => candidate.id === driverId);
  if (driver === undefined || others.length > 0) return `Feature ${id} needs exactly one driver named ${driverId}.`;
  if (!options.isTrusted(driver.origin)) return `Driver ${driverId} is not trusted.`;
  const expected = canonicalJson(driver.envTemplate?.['SVEGA_EXPECTED_JSON']);
  if (expected === undefined) return `Driver ${driverId} has no valid expected JSON.`;
  const requirement: FeatureRequirement = {
    featureId: id, driverId, expected, command: driver.exercise, ...(scenario === undefined ? {} : { scenario }),
  };
  return { entry, driver, requirement };
}

async function planSelection(candidate: Candidate, options: VerifiedCandidateOptions): Promise<Plan> {
  const { repoRoot, baseSha, headSha, trunkSha, candidateSha } = candidate;
  const [checkout, reviewed] = await Promise.all([
    changedPathsWithPreviousNames(repoRoot, trunkSha, candidateSha),
    changedPathsWithPreviousNames(repoRoot, baseSha, headSha),
  ]);
  const paths = [...new Set([...checkout, ...reviewed])].sort();
  const required = options.featureMap.filter((entry) => entry.required === true);
  const touches = (entry: Entry, changed: readonly string[]): boolean => selectMappedFeatures(changed, [entry]).length > 0;
  const selected = required.filter((entry) => touches(entry, paths));
  const uncoveredPaths = paths.filter((path) => !required.some((entry) => touches(entry, [path])));
  const requiredFeatures = selected.map((entry) => entry.id);
  const reasons: string[] = [];
  if (options.featureMap.length === 0) reasons.push('No feature map is defined.');
  if (paths.length === 0) reasons.push('The candidate changes no paths.');
  if (uncoveredPaths.length > 0) reasons.push(`No required feature covers: ${uncoveredPaths.join(', ')}`);
  if (!selected.every((entry) => touches(entry, checkout))) {
    reasons.push('Required features differ between the reviewed change and the candidate checkout.');
  }
  if (new Set(requiredFeatures).size !== requiredFeatures.length) reasons.push('A required feature id is listed more than once.');
  const features: PlannedFeature[] = [];
  for (const entry of selected) {
    const planned = planFeature(entry, options);
    if (typeof planned === 'string') reasons.push(planned);
    else features.push(planned);
  }
  return { features, requiredFeatures, uncoveredPaths, reasons };
}

function driverOptions(candidate: Candidate, plan: Plan, options: VerifiedCandidateOptions): FeatureDriverOptions {
  const drivers = plan.features.map(({ driver }) => driver);
  return {
    repoRoot: candidate.repoRoot, baseSha: candidate.trunkSha, headSha: candidate.candidateSha,
    cacheRoot: join(resolve(options.cacheRoot), 'runs'),
    featureMap: plan.features.map(({ entry }) => entry),
    drivers: [...new Set(drivers)],
    authorization: { trust: 'trusted', approvedDriverIds: drivers.map(({ id }) => id) },
  };
}

async function readArtifacts(evidence: FeatureDriverEvidence): Promise<readonly FeatureArtifactBytes[]> {
  const { workdir } = evidence;
  if (workdir === undefined) throw new Error(`Feature ${evidence.featureId} has no evidence directory.`);
  return Promise.all(evidence.artifacts.map(async ({ path, sha256 }) => {
    const bytes = await readFile(join(workdir, 'evidence', path));
    if (createHash('sha256').update(bytes).digest('hex') !== sha256) {
      throw new Error(`Feature ${evidence.featureId} artifact changed after the run: ${path}`);
    }
    return { path, bytes };
  }));
}

async function toRecord(evidence: FeatureDriverEvidence, { requirement }: PlannedFeature): Promise<FeatureRecord> {
  const { exercise } = evidence.steps;
  if (exercise === undefined || exercise.exitCode === null || evidence.observed === undefined) {
    throw new Error(`Feature ${evidence.featureId} has no complete observation.`);
  }
  const { featureId, driverId, scenario, expected } = requirement;
  return {
    featureId, driverId, expected, ...(scenario === undefined ? {} : { scenario }),
    observed: canonicalValue(evidence.observed),
    command: exercise.command,
    exitCode: exercise.exitCode,
    stdoutSha256: exercise.stdoutSha256,
    stderrSha256: exercise.stderrSha256,
    artifacts: await readArtifacts(evidence),
  };
}

async function observe(
  candidate: Candidate, plan: Plan, options: VerifiedCandidateOptions,
): Promise<{ readonly records: readonly FeatureRecord[] } | Outcome> {
  const report = await runFeatureDrivers(driverOptions(candidate, plan, options));
  const failures = report.features
    .filter((feature) => feature.status !== 'pass')
    .map((feature) => `${feature.featureId}: ${feature.reasons.join(' ')}`);
  if (failures.length > 0) return { reasons: failures };
  const records = await Promise.all(plan.features.map((planned) => {
    const evidence = report.features.find((feature) => feature.featureId === planned.requirement.featureId);
    if (evidence === undefined) throw new Error(`Feature ${planned.requirement.featureId} was not run.`);
    return toRecord(evidence, planned);
  }));
  return { records };
}

async function evaluate(
  options: VerifiedCandidateOptions, use: (candidate: Candidate, plan: Plan) => Promise<Outcome>,
): Promise<VerifiedCandidateResult> {
  let candidateTreeSha = '';
  let plan: Plan = { features: [], requiredFeatures: [], uncoveredPaths: [], reasons: [] };
  let outcome: Outcome;
  try {
    outcome = await withCandidate(options, async (candidate) => {
      candidateTreeSha = candidate.candidateTreeSha;
      plan = await planSelection(candidate, options);
      return plan.reasons.length > 0 ? { reasons: plan.reasons } : use(candidate, plan);
    });
  } catch (error) {
    outcome = { reasons: [error instanceof Error ? error.message : String(error)] };
  }
  const valid = outcome.reasons.length === 0;
  const { requiredFeatures, uncoveredPaths } = plan;
  return {
    valid, reasons: outcome.reasons, candidateTreeSha, requiredFeatures, uncoveredPaths,
    coveredFeatures: valid ? requiredFeatures : [],
    ...(outcome.receiptPath === undefined ? {} : { receiptPath: outcome.receiptPath }),
  };
}

export async function issueVerifiedCandidate(options: VerifiedCandidateOptions): Promise<VerifiedCandidateResult> {
  return evaluate(options, async (candidate, plan) => {
    const observation = await observe(candidate, plan, options);
    return 'records' in observation ? { reasons: ['No receipt was stored.'] } : observation;
  });
}
