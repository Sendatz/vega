import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type {
  CostMetric, MetricReading, ModeBudget, ResolvedPolicySet, TestBudgetAdapter,
  TestBudgetModeReceipt, TestBudgetReceipt,
} from '../types.js';
import { writeJsonAtomic } from './cache.js';
import { signReceiptDigest, verifyReceiptSignature } from './receipt-signature.js';
import { resolveEffectiveModeBudgets, type SuiteBudgetObservation, type UnitBudgetObservation } from './test-budget.js';
import { buildTestInventorySnapshot, classifyRecognizedTestPath, type TestInventorySnapshot } from './test-inventory.js';

export const TEST_BUDGET_RECEIPT_SCHEMA = 'svega-test-budget-receipt-v1' as const;

const FULL_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

const VALID_ADAPTERS: ReadonlySet<string> = new Set<TestBudgetAdapter>([
  'auto', 'node-test', 'jest', 'vitest', 'pytest', 'go-test', 'libtest', 'dart-test', 'generic',
]);

const VALID_COVERAGES: ReadonlySet<string> = new Set(['structural-only', 'observed', 'enforced']);

const VALID_METRICS: ReadonlySet<string> = new Set<CostMetric>([
  'units', 'cases', 'sourceBytes', 'spawnAttempts', 'workerStarts', 'realTimerRequests',
  'requestedDelayMs', 'blockingWaits', 'networkAttempts', 'fsOps', 'fixtureBytes', 'moduleBytes', 'fuel',
]);

export interface TestBudgetReceiptInput {
  readonly policyDigest: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly trunkSha: string;
  readonly candidateTreeSha: string;
  readonly ownerId: string;
  readonly verifierId: string;
  readonly modes: Readonly<Record<string, TestBudgetModeReceipt>>;
  readonly recoveryDigest?: string;
  readonly issuedAt?: string;
  readonly signingKey?: string;
}

export interface TestBudgetReceiptExpectation {
  readonly baseSha: string;
  readonly headSha: string;
  readonly trunkSha: string;
  readonly candidateTreeSha: string;
  readonly policyDigest: string;
  readonly ownerId?: string;
  readonly verifierId?: string;
  readonly requiredModes: Readonly<Record<string, ModeBudget>>;
  readonly signingKey?: string;
  readonly requireSignature?: boolean;
}

export type TestBudgetReceiptFailure =
  | 'malformed-receipt'
  | 'digest-mismatch'
  | 'key-missing'
  | 'invalid-signature'
  | 'identity-mismatch'
  | 'revision-mismatch'
  | 'missing-mode'
  | 'adapter-mismatch'
  | 'coverage-insufficient';

export type TestBudgetReceiptVerification =
  | { readonly valid: true; readonly receipt: TestBudgetReceipt }
  | { readonly valid: false; readonly failure: TestBudgetReceiptFailure; readonly reason: string };

export interface StoredBaselineObservation {
  readonly version: 1;
  readonly treeSha: string;
  readonly mode: string;
  readonly adapter: TestBudgetAdapter;
  readonly inventory: TestInventorySnapshot;
  readonly observation: SuiteBudgetObservation;
  readonly totalCases?: number;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFullNonzeroOid(value: unknown, width?: number): value is string {
  return typeof value === 'string'
    && FULL_OID.test(value)
    && !/^0+$/.test(value)
    && (width === undefined || value.length === width);
}

function isNonEmptyIdentity(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function foldIdentity(value: string): string {
  return value.trim().toUpperCase().toLowerCase();
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) => (isRecord(entry)
    ? Object.fromEntries(Object.keys(entry).sort().map((key) => [key, entry[key]]))
    : entry));
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function computePortableTestBudgetPolicyDigest(
  policy: Pick<ResolvedPolicySet, 'policyPreset' | 'testBudget' | 'tests'>,
): string {
  const effectiveModes = resolveEffectiveModeBudgets(policy, policy.policyPreset);
  const portableTests: Record<string, { readonly command: string; readonly isolatedCommand?: string }> = {};
  for (const modeName of Object.keys(policy.tests).sort()) {
    const spec = policy.tests[modeName];
    if (spec === undefined) continue;
    portableTests[modeName] = {
      command: spec.command,
      ...(spec.isolatedCommand === undefined ? {} : { isolatedCommand: spec.isolatedCommand }),
    };
  }
  return sha256Hex(canonicalJson({
    version: 1,
    policyPreset: policy.policyPreset,
    configured: policy.testBudget !== undefined,
    modes: effectiveModes,
    tests: portableTests,
  }));
}

export function computeTestBudgetReceiptDigest(
  body: Omit<TestBudgetReceipt, 'issuedAt' | 'receiptDigest' | 'signature'>,
): string {
  const normalizedModes: Record<string, TestBudgetModeReceipt> = {};
  for (const modeName of Object.keys(body.modes).sort()) {
    const entry = body.modes[modeName];
    if (entry === undefined) continue;
    normalizedModes[modeName] = {
      adapter: entry.adapter,
      coverage: entry.coverage,
      scope: entry.scope,
      evidenceDigest: entry.evidenceDigest,
      decision: entry.decision,
      totalUnits: entry.totalUnits,
      ...(entry.totalCases === undefined ? {} : { totalCases: entry.totalCases }),
    };
  }
  return sha256Hex(canonicalJson({
    schema: TEST_BUDGET_RECEIPT_SCHEMA,
    version: 1,
    policyDigest: body.policyDigest,
    baseSha: body.baseSha,
    headSha: body.headSha,
    trunkSha: body.trunkSha,
    candidateTreeSha: body.candidateTreeSha,
    ownerId: body.ownerId,
    verifierId: body.verifierId,
    modes: normalizedModes,
    ...(body.recoveryDigest === undefined ? {} : { recoveryDigest: body.recoveryDigest }),
  }));
}

function isModeReceipt(value: unknown): value is TestBudgetModeReceipt {
  if (!isRecord(value)) return false;
  const { adapter, coverage, scope, evidenceDigest, decision, totalUnits, totalCases } = value;
  return typeof adapter === 'string' && VALID_ADAPTERS.has(adapter)
    && typeof coverage === 'string' && VALID_COVERAGES.has(coverage)
    && scope === 'candidate'
    && typeof evidenceDigest === 'string' && SHA256_HEX.test(evidenceDigest)
    && decision === 'pass'
    && typeof totalUnits === 'number' && Number.isSafeInteger(totalUnits) && totalUnits >= 0
    && (totalCases === undefined || (typeof totalCases === 'number' && Number.isSafeInteger(totalCases) && totalCases >= 0));
}

export function isTestBudgetReceipt(value: unknown): value is TestBudgetReceipt {
  if (!isRecord(value)) return false;
  const {
    schema, version, policyDigest, baseSha, headSha, trunkSha, candidateTreeSha,
    ownerId, verifierId, modes, recoveryDigest, issuedAt, receiptDigest, signature,
  } = value;
  if (schema !== TEST_BUDGET_RECEIPT_SCHEMA || version !== 1) return false;
  if (typeof policyDigest !== 'string' || !SHA256_HEX.test(policyDigest)) return false;
  if (!isFullNonzeroOid(headSha)) return false;
  const width = headSha.length;
  if (!isFullNonzeroOid(baseSha, width) || !isFullNonzeroOid(trunkSha, width) || !isFullNonzeroOid(candidateTreeSha, width)) {
    return false;
  }
  if (!isNonEmptyIdentity(ownerId) || !isNonEmptyIdentity(verifierId)) return false;
  if (foldIdentity(ownerId) === foldIdentity(verifierId)) return false;
  if (typeof issuedAt !== 'string' || !Number.isFinite(Date.parse(issuedAt))) return false;
  if (typeof receiptDigest !== 'string' || !SHA256_HEX.test(receiptDigest)) return false;
  if (signature !== undefined && (typeof signature !== 'string' || !SHA256_HEX.test(signature))) return false;
  if (recoveryDigest !== undefined && (typeof recoveryDigest !== 'string' || !SHA256_HEX.test(recoveryDigest))) return false;
  if (!isRecord(modes)) return false;
  return Object.entries(modes).every(([modeName, entry]) => modeName.trim() !== '' && isModeReceipt(entry));
}

export function createTestBudgetReceipt(input: TestBudgetReceiptInput): TestBudgetReceipt {
  if (!SHA256_HEX.test(input.policyDigest)) {
    throw new Error('Test budget receipt requires a SHA-256 policyDigest.');
  }
  if (input.recoveryDigest !== undefined && !SHA256_HEX.test(input.recoveryDigest)) {
    throw new Error('Test budget receipt requires a SHA-256 recoveryDigest when supplied.');
  }
  if (!isFullNonzeroOid(input.headSha)) {
    throw new Error('Test budget receipt requires full non-zero commit/tree OIDs.');
  }
  const width = input.headSha.length;
  if (!isFullNonzeroOid(input.baseSha, width)
    || !isFullNonzeroOid(input.trunkSha, width)
    || !isFullNonzeroOid(input.candidateTreeSha, width)) {
    throw new Error('Test budget receipt revision OIDs must share a valid full OID width.');
  }
  const ownerId = input.ownerId.trim();
  const verifierId = input.verifierId.trim();
  if (ownerId === '' || verifierId === '' || foldIdentity(ownerId) === foldIdentity(verifierId)) {
    throw new Error('Test budget receipt requires distinct non-empty ownerId and verifierId.');
  }
  if (input.signingKey !== undefined && input.signingKey.trim() === '') {
    throw new Error('Test budget receipt signingKey cannot be blank when supplied.');
  }

  const normalizedModes: Record<string, TestBudgetModeReceipt> = {};
  for (const modeName of Object.keys(input.modes).sort()) {
    const entry = input.modes[modeName];
    if (entry === undefined || modeName.trim() === '' || !isModeReceipt(entry)) {
      throw new Error(`Test budget receipt contains an invalid candidate mode outcome for "${modeName}".`);
    }
    normalizedModes[modeName] = {
      adapter: entry.adapter,
      coverage: entry.coverage,
      scope: 'candidate',
      evidenceDigest: entry.evidenceDigest,
      decision: 'pass',
      totalUnits: entry.totalUnits,
      ...(entry.totalCases === undefined ? {} : { totalCases: entry.totalCases }),
    };
  }

  const issuedAt = input.issuedAt ?? new Date().toISOString();
  if (!Number.isFinite(Date.parse(issuedAt))) {
    throw new Error('Test budget receipt issuedAt must be a valid ISO timestamp.');
  }

  const draft = {
    schema: TEST_BUDGET_RECEIPT_SCHEMA,
    version: 1 as const,
    policyDigest: input.policyDigest,
    baseSha: input.baseSha,
    headSha: input.headSha,
    trunkSha: input.trunkSha,
    candidateTreeSha: input.candidateTreeSha,
    ownerId,
    verifierId,
    modes: normalizedModes,
    ...(input.recoveryDigest === undefined ? {} : { recoveryDigest: input.recoveryDigest }),
  };
  const receiptDigest = computeTestBudgetReceiptDigest(draft);
  const signature = input.signingKey === undefined ? undefined : signReceiptDigest(receiptDigest, input.signingKey);
  return {
    ...draft,
    issuedAt,
    receiptDigest,
    ...(signature === undefined ? {} : { signature }),
  };
}

function requiredCoverageForMode(budget: ModeBudget): 'structural-only' | 'observed' | 'enforced' {
  const req = budget.require ?? {};
  let needsObserved = false;
  for (const [key, assurance] of Object.entries(req)) {
    if (assurance === undefined) continue;
    if (assurance === 'enforced') return 'enforced';
    if (key !== 'units' && key !== 'sourceBytes') needsObserved = true;
  }
  return needsObserved ? 'observed' : 'structural-only';
}

function coverageSatisfies(
  actual: 'structural-only' | 'observed' | 'enforced',
  required: 'structural-only' | 'observed' | 'enforced',
): boolean {
  if (required === 'structural-only') return true;
  if (required === 'observed') return actual === 'observed' || actual === 'enforced';
  return actual === 'enforced';
}

export function verifyTestBudgetReceipt(
  value: unknown,
  expectation: TestBudgetReceiptExpectation,
): TestBudgetReceiptVerification {
  if (!isTestBudgetReceipt(value)) {
    return { valid: false, failure: 'malformed-receipt', reason: 'Stored test-budget receipt is missing or malformed.' };
  }
  const expectedDigest = computeTestBudgetReceiptDigest(value);
  if (value.receiptDigest !== expectedDigest) {
    return { valid: false, failure: 'digest-mismatch', reason: 'Test-budget receipt digest does not match its body.' };
  }
  const needsSignature = expectation.requireSignature === true || expectation.signingKey !== undefined;
  if (needsSignature) {
    if (expectation.signingKey === undefined || expectation.signingKey.trim() === '') {
      return { valid: false, failure: 'key-missing', reason: 'A verifier signing key is required to verify the test-budget receipt.' };
    }
    if (value.signature === undefined || !verifyReceiptSignature(expectedDigest, value.signature, expectation.signingKey)) {
      return { valid: false, failure: 'invalid-signature', reason: 'Test-budget receipt signature is missing or invalid.' };
    }
  }
  if (value.baseSha !== expectation.baseSha
    || value.headSha !== expectation.headSha
    || value.trunkSha !== expectation.trunkSha
    || value.candidateTreeSha !== expectation.candidateTreeSha
    || value.policyDigest !== expectation.policyDigest) {
    return {
      valid: false,
      failure: 'revision-mismatch',
      reason: 'Test-budget receipt does not match the live trunk, candidate tree, or policy digest.',
    };
  }
  if (expectation.ownerId !== undefined && foldIdentity(value.ownerId) !== foldIdentity(expectation.ownerId)) {
    return { valid: false, failure: 'identity-mismatch', reason: 'Test-budget receipt ownerId does not match the reviewed patch owner.' };
  }
  if (expectation.verifierId !== undefined && foldIdentity(value.verifierId) !== foldIdentity(expectation.verifierId)) {
    return { valid: false, failure: 'identity-mismatch', reason: 'Test-budget receipt verifierId does not match the reviewed patch verifier.' };
  }

  for (const [modeName, modeBudget] of Object.entries(expectation.requiredModes)) {
    const modeReceipt = Object.hasOwn(value.modes, modeName) ? value.modes[modeName] : undefined;
    if (modeReceipt === undefined) {
      return { valid: false, failure: 'missing-mode', reason: `Test-budget receipt is missing required mode "${modeName}".` };
    }
    if (modeBudget.adapter !== undefined && modeBudget.adapter !== 'auto' && modeReceipt.adapter !== modeBudget.adapter) {
      return {
        valid: false,
        failure: 'adapter-mismatch',
        reason: `Test-budget receipt mode "${modeName}" used adapter "${modeReceipt.adapter}" instead of pinned "${modeBudget.adapter}".`,
      };
    }
    const minCoverage = requiredCoverageForMode(modeBudget);
    if (!coverageSatisfies(modeReceipt.coverage, minCoverage)) {
      return {
        valid: false,
        failure: 'coverage-insufficient',
        reason: `Test-budget receipt mode "${modeName}" coverage "${modeReceipt.coverage}" does not satisfy required "${minCoverage}".`,
      };
    }
  }

  return { valid: true, receipt: value };
}

async function assertPlainCacheChain(cacheRoot: string, segments: readonly string[]): Promise<void> {
  let current = resolve(cacheRoot);
  for (const segment of segments) {
    current = join(current, segment);
    const st = await lstat(current).catch((err: unknown) => {
      if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return undefined;
      throw err;
    });
    if (st === undefined) return;
    if (!st.isDirectory()) {
      throw new Error(`Test-budget cache path is not a plain directory: ${current}`);
    }
  }
}

async function readRegularJsonFile(filePath: string): Promise<unknown> {
  const st = await lstat(filePath).catch((err: unknown) => {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return undefined;
    throw err;
  });
  if (st === undefined || !st.isFile()) return undefined;
  const parentReal = await realpath(dirname(filePath)).catch(() => undefined);
  const fileReal = await realpath(filePath).catch(() => undefined);
  if (parentReal === undefined || fileReal !== join(parentReal, filePath.slice(dirname(filePath).length + 1))) {
    return undefined;
  }
  try {
    return JSON.parse(await readFile(filePath, 'utf8')) as unknown;
  } catch {
    return undefined;
  }
}

export function testBudgetReceiptFilePath(cacheRoot: string, headSha: string, candidateTreeSha: string): string {
  if (!isFullNonzeroOid(headSha) || !isFullNonzeroOid(candidateTreeSha, headSha.length)) {
    throw new Error('Full non-zero headSha and candidateTreeSha are required.');
  }
  return join(resolve(cacheRoot), 'test-budget', 'v1', 'receipts', headSha, `${candidateTreeSha}.json`);
}

export async function writeStoredTestBudgetReceipt(cacheRoot: string, receipt: TestBudgetReceipt): Promise<string> {
  const filePath = testBudgetReceiptFilePath(cacheRoot, receipt.headSha, receipt.candidateTreeSha);
  await assertPlainCacheChain(cacheRoot, ['test-budget', 'v1', 'receipts', receipt.headSha]);
  await writeJsonAtomic(filePath, receipt);
  return filePath;
}

export async function readStoredTestBudgetReceipt(
  cacheRoot: string,
  headSha: string,
  candidateTreeSha: string,
): Promise<unknown> {
  const filePath = testBudgetReceiptFilePath(cacheRoot, headSha, candidateTreeSha);
  await assertPlainCacheChain(cacheRoot, ['test-budget', 'v1', 'receipts', headSha]);
  return readRegularJsonFile(filePath);
}

export function computeBaselineObservationCacheKey(input: {
  readonly treeSha: string;
  readonly mode: string;
  readonly command: string;
  readonly nodeVersion: string;
}): string {
  if (!isFullNonzeroOid(input.treeSha)) {
    throw new Error('Full non-zero treeSha is required for baseline cache key.');
  }
  return sha256Hex(canonicalJson({
    version: 2,
    treeSha: input.treeSha,
    mode: input.mode,
    command: input.command,
    nodeVersion: input.nodeVersion,
    platform: process.platform,
    arch: process.arch,
  }));
}

function isMetricReading(value: unknown): value is MetricReading {
  if (!isRecord(value)) return false;
  if (value.kind === 'known') {
    return (value.assurance === 'observed' || value.assurance === 'enforced')
      && typeof value.value === 'number' && Number.isSafeInteger(value.value) && value.value >= 0
      && typeof value.boundary === 'string' && value.boundary.length > 0;
  }
  if (value.kind === 'partial' || value.kind === 'unsupported') {
    return typeof value.reason === 'string' && value.reason.length > 0;
  }
  return false;
}

function isMetricsMap(value: unknown): value is Readonly<Partial<Record<CostMetric, MetricReading>>> {
  if (!isRecord(value)) return false;
  return Object.entries(value).every(([k, v]) => VALID_METRICS.has(k) && isMetricReading(v));
}

function parseStoredBaselineObservation(raw: unknown, expectedTreeSha: string, expectedMode: string): StoredBaselineObservation | undefined {
  if (!isRecord(raw) || raw.version !== 1 || raw.treeSha !== expectedTreeSha || raw.mode !== expectedMode) return undefined;
  if (typeof raw.adapter !== 'string' || !VALID_ADAPTERS.has(raw.adapter)) return undefined;
  if (raw.totalCases !== undefined && (typeof raw.totalCases !== 'number' || !Number.isSafeInteger(raw.totalCases) || raw.totalCases < 0)) {
    return undefined;
  }
  if (!isRecord(raw.inventory) || !Array.isArray(raw.inventory.units) || typeof raw.inventory.provisional !== 'boolean') return undefined;
  const invEntries = [];
  for (const entry of raw.inventory.units as readonly unknown[]) {
    if (!isRecord(entry) || typeof entry.path !== 'string' || typeof entry.blobOid !== 'string' || !FULL_OID.test(entry.blobOid)) {
      return undefined;
    }
    if (typeof entry.sourceBytes !== 'number' || !Number.isSafeInteger(entry.sourceBytes) || entry.sourceBytes < 0) return undefined;
    const family = classifyRecognizedTestPath(entry.path);
    if (family === undefined || entry.family !== family) return undefined;
    invEntries.push({ path: entry.path, family, blobOid: entry.blobOid, sourceBytes: entry.sourceBytes });
  }
  const inventory = buildTestInventorySnapshot(invEntries, raw.inventory.provisional);
  if (inventory.totalUnits !== raw.inventory.totalUnits || inventory.totalSourceBytes !== raw.inventory.totalSourceBytes) {
    return undefined;
  }

  if (!isRecord(raw.observation) || !Array.isArray(raw.observation.units) || typeof raw.observation.provisional !== 'boolean') {
    return undefined;
  }
  if (!isMetricsMap(raw.observation.suiteMetrics)) return undefined;
  const unitObs: UnitBudgetObservation[] = [];
  for (const u of raw.observation.units as readonly unknown[]) {
    if (!isRecord(u) || typeof u.path !== 'string' || typeof u.blobOid !== 'string' || !FULL_OID.test(u.blobOid)) return undefined;
    if (!isMetricsMap(u.metrics)) return undefined;
    unitObs.push({ path: u.path, blobOid: u.blobOid, metrics: u.metrics });
  }

  return {
    version: 1,
    treeSha: expectedTreeSha,
    mode: expectedMode,
    adapter: raw.adapter as TestBudgetAdapter,
    inventory,
    observation: {
      units: unitObs,
      suiteMetrics: raw.observation.suiteMetrics,
      provisional: raw.observation.provisional,
    },
    ...(raw.totalCases === undefined ? {} : { totalCases: raw.totalCases }),
  };
}

export function testBudgetBaselineCachePath(cacheRoot: string, cacheKey: string): string {
  if (!SHA256_HEX.test(cacheKey)) {
    throw new Error('SHA-256 baseline cacheKey is required.');
  }
  return join(resolve(cacheRoot), 'test-budget', 'v1', 'baselines', `${cacheKey}.json`);
}

export async function readCachedBaselineObservation(
  cacheRoot: string,
  cacheKey: string,
  expectedTreeSha: string,
  expectedMode: string,
): Promise<StoredBaselineObservation | undefined> {
  const filePath = testBudgetBaselineCachePath(cacheRoot, cacheKey);
  await assertPlainCacheChain(cacheRoot, ['test-budget', 'v1', 'baselines']);
  const raw = await readRegularJsonFile(filePath);
  return parseStoredBaselineObservation(raw, expectedTreeSha, expectedMode);
}

export async function writeCachedBaselineObservation(
  cacheRoot: string,
  cacheKey: string,
  entry: StoredBaselineObservation,
): Promise<string> {
  const filePath = testBudgetBaselineCachePath(cacheRoot, cacheKey);
  await assertPlainCacheChain(cacheRoot, ['test-budget', 'v1', 'baselines']);
  await writeJsonAtomic(filePath, entry);
  return filePath;
}
