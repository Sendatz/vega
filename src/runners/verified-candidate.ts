import { createHash, randomUUID } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath, rename, rm, type FileHandle } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { selectMappedFeatures } from '../core/feature-map.js';
import {
  createFeatureReceipt, hashFeatureArtifacts, verifyFeatureReceipt,
  type FeatureArtifactBytes, type FeatureReceiptExpectation, type FeatureRecord, type FeatureRequirement,
} from '../core/feature-receipt.js';
import { INEXACT_NUMBER, parseObservationJson } from '../core/observation-json.js';
import type { PackOrigin, ResolvedVerifyPackConfig } from '../types.js';
import { withCandidate, type Candidate, type CandidateInput } from './candidate.js';
import {
  changedPathsWithPreviousNames, runFeatureBaseline, runFeatureDrivers,
  type FeatureDriverEvidence, type FeatureDriverOptions, type FeatureDriverReport,
} from './feature-driver.js';
import { canonicalPath } from './verify.js';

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

export interface PlannedFeature {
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

interface PinnedDirectory {
  readonly path: string;
  readonly identity: string;
}

interface ReceiptStore {
  readonly directory: string;
  readonly pins: readonly PinnedDirectory[];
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

const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function decodeStored(bytes: Uint8Array, ref: string): string {
  try {
    return strictUtf8.decode(bytes);
  } catch {
    throw new Error(`Stored evidence is not valid UTF-8: ${ref}`);
  }
}

function sha256(value: Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

export function canonicalValue(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) => (isRecord(entry)
    ? Object.fromEntries(Object.keys(entry).sort().map((key) => [key, entry[key]]))
    : entry));
}

type Canonical = { readonly ok: true; readonly json: string } | { readonly ok: false; readonly problem: 'syntax' | 'number' };

function canonicalJson(raw: string | undefined): Canonical {
  const parsed = raw === undefined ? undefined : parseObservationJson(raw);
  if (parsed === undefined) return { ok: false, problem: 'syntax' };
  return parsed.ok ? { ok: true, json: canonicalValue(parsed.value) } : parsed;
}

export function planFeature(entry: Entry, options: VerifiedCandidateOptions): PlannedFeature | string {
  const { id, driverId, scenario } = entry;
  if (!isText(id) || !isText(driverId) || (scenario !== undefined && !isText(scenario))) {
    return `Feature "${id}" has a blank id, driver id, or scenario.`;
  }
  if (!options.isTrusted(entry.origin)) return `Feature ${id} comes from a pack that is not trusted.`;
  const [driver, ...others] = options.drivers.filter((candidate) => candidate.id === driverId);
  if (driver === undefined || others.length > 0) return `Feature ${id} needs exactly one driver named ${driverId}.`;
  if (!options.isTrusted(driver.origin)) return `Driver ${driverId} is not trusted.`;
  const parsedExpected = canonicalJson(driver.envTemplate?.['SVEGA_EXPECTED_JSON']);
  if (!parsedExpected.ok) {
    return parsedExpected.problem === 'number'
      ? `Driver ${driverId} expected JSON ${INEXACT_NUMBER}`
      : `Driver ${driverId} has no valid expected JSON.`;
  }
  const expected = parsedExpected.json;
  const requirement: FeatureRequirement = {
    featureId: id, driverId, expected, command: driver.exercise, ...(scenario === undefined ? {} : { scenario }),
  };
  const approved = driver.envTemplate?.['SVEGA_BEFORE_JSON'];
  if (!options.bug && approved === undefined) return { entry, driver, requirement };
  const before = canonicalJson(approved);
  if (!before.ok && before.problem === 'number') return `Driver ${driverId} before observation ${INEXACT_NUMBER}`;
  if (!before.ok || before.json === expected) {
    return `Driver ${driverId} has no approved before observation that differs from the expected value.`;
  }
  if (scenario === undefined) return `Feature ${id} needs a named scenario for its before-run.`;
  return { entry, driver, requirement: { ...requirement, bug: { failureReason: before.json } } };
}

function inputReasons(options: VerifiedCandidateOptions): readonly string[] {
  const { ownerId, verifierId, signingKey, policyDigest } = options;
  const reasons: string[] = [];
  if (!isText(signingKey)) reasons.push('A signing key is required.');
  if (!isText(ownerId) || !isText(verifierId) || ownerId.trim().toLowerCase() === verifierId.trim().toLowerCase()) {
    reasons.push('Owner and verifier must be two named identities.');
  }
  if (!/^[0-9a-f]{64}$/.test(policyDigest)) reasons.push('A SHA-256 policy digest is required.');
  return reasons;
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
  const reasons = [...inputReasons(options)];
  if (options.featureMap.length === 0) reasons.push('No feature map is defined.');
  if (paths.length === 0) reasons.push('The candidate changes no paths.');
  if (uncoveredPaths.length > 0) reasons.push(`No required feature covers: ${uncoveredPaths.join(', ')}`);
  if (!selected.every((entry) => touches(entry, checkout) && touches(entry, reviewed))) {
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

function driverOptions(
  candidate: Candidate, features: readonly PlannedFeature[], options: VerifiedCandidateOptions,
): FeatureDriverOptions {
  const drivers = features.map(({ driver }) => driver);
  return {
    repoRoot: candidate.repoRoot, baseSha: candidate.trunkSha, headSha: candidate.candidateSha,
    cacheRoot: join(resolve(options.cacheRoot), 'runs'),
    featureMap: features.map(({ entry }) => entry),
    drivers: [...new Set(drivers)],
    authorization: { trust: 'trusted', approvedDriverIds: drivers.map(({ id }) => id) },
  };
}

async function readArtifacts(evidence: FeatureDriverEvidence): Promise<readonly FeatureArtifactBytes[]> {
  const { workdir } = evidence;
  if (workdir === undefined) throw new Error(`Feature ${evidence.featureId} has no evidence directory.`);
  return Promise.all(evidence.artifacts.map(async ({ path, sha256: digest }) => {
    const bytes = await readFile(join(workdir, 'evidence', path));
    if (sha256(bytes) !== digest) {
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

async function recordsFor(
  features: readonly PlannedFeature[], report: FeatureDriverReport, succeeded: (evidence: FeatureDriverEvidence) => boolean,
): Promise<{ readonly records: readonly FeatureRecord[] } | Outcome> {
  const failures = report.features
    .filter((evidence) => !succeeded(evidence))
    .map((evidence) => `${evidence.featureId}: ${evidence.reasons.join(' ')}`);
  if (failures.length > 0) return { reasons: failures };
  const records = await Promise.all(features.map((planned) => {
    const evidence = report.features.find((feature) => feature.featureId === planned.requirement.featureId);
    if (evidence === undefined) throw new Error(`Feature ${planned.requirement.featureId} was not run.`);
    return toRecord(evidence, planned);
  }));
  return { records };
}

async function observe(
  candidate: Candidate, plan: Plan, options: VerifiedCandidateOptions,
): Promise<{ readonly records: readonly FeatureRecord[] } | Outcome> {
  const report = await runFeatureDrivers(driverOptions(candidate, plan.features, options));
  const after = await recordsFor(plan.features, report, (evidence) => evidence.status === 'pass');
  const bugs = plan.features.filter(({ requirement }) => requirement.bug !== undefined);
  if (!('records' in after) || bugs.length === 0) return after;
  const baseline = await runFeatureBaseline(driverOptions(candidate, bugs, options));
  const before = await recordsFor(bugs, baseline, (evidence) => evidence.reproduced === true);
  if (!('records' in before)) return before;
  return {
    records: after.records.map((record) => {
      const failed = before.records.find(({ featureId }) => featureId === record.featureId);
      return failed === undefined ? record : { ...record, before: { ...failed, failureReason: failed.observed } };
    }),
  };
}

function expectationOf(
  candidate: Candidate, plan: Plan, options: VerifiedCandidateOptions, records: readonly FeatureRecord[],
): FeatureReceiptExpectation {
  const { headSha, baseSha, trunkSha, candidateTreeSha } = candidate;
  const { policyDigest, ownerId, verifierId, signingKey } = options;
  return {
    headSha, baseSha, trunkSha, candidateTreeSha, policyDigest, ownerId, verifierId,
    required: plan.features.map(({ requirement }) => requirement),
    records,
    unattended: true,
    ...(signingKey === undefined ? {} : { signingKey }),
  };
}

async function receiptDirectory(options: VerifiedCandidateOptions): Promise<string> {
  return join(await canonicalPath(resolve(options.cacheRoot)), 'verified-candidates', options.headSha);
}

async function assertPlainDirectories(root: string, segments: readonly string[]): Promise<void> {
  let path = root;
  for (const segment of segments) {
    path = join(path, segment);
    const stats = await lstat(path).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (stats === undefined) return;
    if (!stats.isDirectory()) throw new Error(`Cache path is not a plain directory: ${path}`);
  }
}

function identityOf({ dev, ino }: BigIntStats): string {
  return `${dev}:${ino}`;
}

async function pinDirectory(path: string): Promise<PinnedDirectory> {
  const stats = await lstat(path, { bigint: true });
  if (!stats.isDirectory()) throw new Error(`Cache path is not a plain directory: ${path}`);
  return { path, identity: identityOf(stats) };
}

async function pinStore(directory: string): Promise<ReceiptStore> {
  const levels = [dirname(dirname(directory)), dirname(directory), directory, join(directory, 'blobs')];
  return { directory, pins: await Promise.all(levels.map(pinDirectory)) };
}

async function assertPinned({ pins }: ReceiptStore): Promise<void> {
  for (const { path, identity } of pins) {
    const current = await pinDirectory(path);
    if (current.identity !== identity) throw new Error(`Cache directory was replaced: ${path}`);
  }
}

async function assertSameFile(path: string, opened: BigIntStats): Promise<void> {
  const current = await lstat(path, { bigint: true });
  if (!current.isFile() || identityOf(current) !== identityOf(opened)) {
    throw new Error(`Cache file was replaced: ${path}`);
  }
}

async function withRegularFile<T>(
  store: ReceiptStore, path: string, flags: number, use: (handle: FileHandle, opened: BigIntStats) => Promise<T>,
): Promise<T> {
  await assertPinned(store);
  const handle = await open(path, flags | (constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    const opened = await handle.stat({ bigint: true });
    await assertSameFile(path, opened);
    await assertPinned(store);
    return await use(handle, opened);
  } finally {
    await handle.close();
  }
}

async function writeAtomically(store: ReceiptStore, ref: string, data: string | Uint8Array): Promise<void> {
  const path = join(store.directory, ref);
  const staged = `${path}.${randomUUID()}`;
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL;
  await withRegularFile(store, staged, flags, async (handle, opened) => {
    await handle.writeFile(data);
    await assertSameFile(staged, opened);
    await assertPinned(store);
    await rename(staged, path);
    await assertSameFile(path, opened);
    await assertPinned(store);
  });
}

async function writeBlob(store: ReceiptStore, data: string | Uint8Array): Promise<string> {
  const bytes = Buffer.from(data);
  const ref = `blobs/${sha256(bytes)}`;
  await writeAtomically(store, ref, bytes);
  return ref;
}

async function storeObservation(store: ReceiptStore, record: FeatureRecord): Promise<object> {
  const { featureId, driverId, scenario, exitCode, stdoutSha256, stderrSha256, observed, artifacts, before } = record;
  const storedBefore = before === undefined ? undefined : await storeObservation(store, before);
  const storedArtifacts: { readonly path: string; readonly ref: string }[] = [];
  for (const { path, bytes } of artifacts) storedArtifacts.push({ path, ref: await writeBlob(store, bytes) });
  return {
    ...(storedBefore === undefined ? {} : { before: storedBefore }),
    featureId, driverId, ...(scenario === undefined ? {} : { scenario }), exitCode, stdoutSha256, stderrSha256,
    observed: await writeBlob(store, observed),
    artifacts: storedArtifacts,
  };
}

async function openReceiptDirectory(options: VerifiedCandidateOptions): Promise<ReceiptStore> {
  const cacheRoot = await canonicalPath(resolve(options.cacheRoot));
  await assertPlainDirectories(cacheRoot, ['runs']);
  await assertPlainDirectories(cacheRoot, ['verified-candidates', options.headSha, 'blobs']);
  const directory = await receiptDirectory(options);
  await mkdir(join(directory, 'blobs'), { recursive: true, mode: 0o700 });
  const store = await pinStore(directory);
  await assertPinned(store);
  await rm(join(directory, 'receipt.json'), { force: true });
  return store;
}

async function issue(candidate: Candidate, plan: Plan, options: VerifiedCandidateOptions): Promise<Outcome> {
  const store = await openReceiptDirectory(options);
  const observation = await observe(candidate, plan, options);
  if (!('records' in observation)) return observation;
  const expectation = expectationOf(candidate, plan, options, observation.records);
  const receipt = createFeatureReceipt({
    ...expectation, features: observation.records.map((record) => hashFeatureArtifacts(record)),
  });
  const verification = verifyFeatureReceipt(receipt, expectation);
  if (!verification.valid) return { reasons: [verification.reason] };
  const observations: object[] = [];
  for (const record of observation.records) observations.push(await storeObservation(store, record));
  await writeAtomically(store, 'receipt.json', JSON.stringify({ receipt, observations }));
  return { reasons: [], receiptPath: join(store.directory, 'receipt.json') };
}

async function readStored(directory: string, ref: string): Promise<Buffer> {
  const path = join(directory, ref);
  const resolved = await realpath(path).catch(() => undefined);
  if (resolved === undefined) throw new Error(`Stored evidence is missing: ${ref}`);
  if (resolved !== path || !(await lstat(path)).isFile()) {
    throw new Error(`Stored evidence is not a regular file inside the cache: ${ref}`);
  }
  const store = await pinStore(directory);
  const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
  return withRegularFile(store, path, flags, async (handle, opened) => {
    const bytes = await handle.readFile();
    await assertSameFile(path, opened);
    await assertPinned(store);
    return bytes;
  });
}

async function readBlob(directory: string, ref: unknown): Promise<Buffer> {
  if (typeof ref !== 'string' || !/^blobs\/[0-9a-f]{64}$/.test(ref)) throw malformed();
  const bytes = await readStored(directory, ref);
  if (`blobs/${sha256(bytes)}` !== ref) throw new Error(`Stored evidence bytes were altered: ${ref}`);
  return bytes;
}

async function readText(directory: string, ref: unknown): Promise<string> {
  return decodeStored(await readBlob(directory, ref), String(ref));
}

function malformed(): Error {
  return new Error('Stored receipt is malformed.');
}

async function loadArtifact(directory: string, value: unknown): Promise<FeatureArtifactBytes> {
  if (!isRecord(value) || typeof value['path'] !== 'string') throw malformed();
  return { path: value['path'], bytes: await readBlob(directory, value['ref']) };
}

async function loadRecord(directory: string, value: unknown, plan: Plan): Promise<FeatureRecord> {
  if (!isRecord(value) || !Array.isArray(value['artifacts'])) throw malformed();
  const { featureId, driverId, scenario, exitCode, stdoutSha256, stderrSha256 } = value;
  if (typeof exitCode !== 'number' || typeof stdoutSha256 !== 'string' || typeof stderrSha256 !== 'string') throw malformed();
  const requirement = plan.features.map((feature) => feature.requirement).find((candidate) =>
    candidate.featureId === featureId && candidate.driverId === driverId && candidate.scenario === scenario);
  if (requirement === undefined) throw new Error('Stored receipt lists a feature that policy does not require.');
  const artifacts: readonly unknown[] = value['artifacts'];
  const before = value['before'] === undefined ? undefined : await loadRecord(directory, value['before'], plan);
  return {
    ...(before === undefined ? {} : { before: { ...before, failureReason: before.observed } }),
    featureId: requirement.featureId,
    driverId: requirement.driverId,
    ...(requirement.scenario === undefined ? {} : { scenario: requirement.scenario }),
    expected: requirement.expected,
    command: requirement.command,
    observed: await readText(directory, value['observed']),
    exitCode, stdoutSha256, stderrSha256,
    artifacts: await Promise.all(artifacts.map((artifact) => loadArtifact(directory, artifact))),
  };
}

function parseBundle(raw: string): { readonly receipt: unknown; readonly observations: readonly unknown[] } {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw malformed();
  }
  if (!isRecord(value) || !Array.isArray(value['observations'])) throw malformed();
  return { receipt: value['receipt'], observations: value['observations'] };
}

async function reload(candidate: Candidate, plan: Plan, options: VerifiedCandidateOptions): Promise<Outcome> {
  const directory = await receiptDirectory(options);
  const bundle = parseBundle(decodeStored(await readStored(directory, 'receipt.json'), 'receipt.json'));
  const records = await Promise.all(bundle.observations.map((value) => loadRecord(directory, value, plan)));
  const verification = verifyFeatureReceipt(bundle.receipt, expectationOf(candidate, plan, options, records));
  return verification.valid
    ? { reasons: [], receiptPath: join(directory, 'receipt.json') }
    : { reasons: [verification.reason] };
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
  return evaluate({ ...options, materialize: true }, (candidate, plan) => issue(candidate, plan, options));
}

export async function checkVerifiedCandidate(options: VerifiedCandidateOptions): Promise<VerifiedCandidateResult> {
  return evaluate(options, (candidate, plan) => reload(candidate, plan, options));
}
