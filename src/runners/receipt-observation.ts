import type { FeatureArtifactBytes, FeatureIdentity, FeatureRecord, FeatureRequirement } from '../core/feature-receipt.js';
import { InvalidStoredEvidence, readBlob, readText, writeBlob, type ReceiptStore } from './receipt-files.js';

type Run = Omit<FeatureRecord, 'before'>;
type Fields = Readonly<Record<string, unknown>>;

function malformed(): Error {
  return new Error('Stored receipt is malformed.');
}

function malformedEvidence(): InvalidStoredEvidence {
  return new InvalidStoredEvidence('Stored receipt is malformed.');
}

function isRecord(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown, invalid: () => Error = malformed): string {
  if (typeof value !== 'string' || value.trim() === '') throw invalid();
  return value;
}

function isDigest(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function metadata(run: Run | Fields, invalid: () => Error = malformed) {
  const { exitCode, stdoutSha256, stderrSha256 } = run;
  if (typeof exitCode !== 'number' || !Number.isSafeInteger(exitCode)
    || !isDigest(stdoutSha256) || !isDigest(stderrSha256)) throw invalid();
  return {
    featureId: text(run.featureId, invalid), driverId: text(run.driverId, invalid),
    ...('scenario' in run ? { scenario: text(run.scenario, invalid) } : {}),
    exitCode, stdoutSha256, stderrSha256,
  };
}

function sameIdentity(a: FeatureIdentity, b: FeatureIdentity): boolean {
  return a.featureId === b.featureId && a.driverId === b.driverId && a.scenario === b.scenario;
}

async function storeRun(store: ReceiptStore, run: Run) {
  const fields = metadata(run);
  const artifacts: { path: string; ref: string }[] = [];
  for (const { path, bytes } of run.artifacts) artifacts.push({ path: text(path), ref: await writeBlob(store, bytes) });
  return { ...fields, observed: await writeBlob(store, run.observed), artifacts };
}

export async function storeObservation(store: ReceiptStore, record: FeatureRecord): Promise<object> {
  const { before } = record;
  if (before === undefined) return storeRun(store, record);
  if ('before' in before || !sameIdentity(record, before)) throw malformed();
  return { before: await storeRun(store, before), ...await storeRun(store, record) };
}

function parseRun(raw: Fields, invalid: () => Error = malformed) {
  if (!Array.isArray(raw.artifacts)) throw invalid();
  const artifacts: readonly unknown[] = raw.artifacts;
  return { fields: metadata(raw, invalid), observed: raw.observed, artifacts };
}

async function loadRun(
  directory: string, run: ReturnType<typeof parseRun>, { expected, command }: FeatureRequirement,
): Promise<Run> {
  const observed = await readText(directory, run.observed);
  const artifacts: FeatureArtifactBytes[] = [];
  for (const item of run.artifacts) {
    if (!isRecord(item)) throw malformedEvidence();
    artifacts.push({ path: text(item.path, malformedEvidence), bytes: await readBlob(directory, item.ref) });
  }
  return { ...run.fields, expected, command, observed, artifacts };
}

export async function loadRecord(
  directory: string, raw: unknown, required: readonly FeatureRequirement[],
): Promise<FeatureRecord> {
  if (!isRecord(raw)) throw malformedEvidence();
  const after = parseRun(raw, malformedEvidence);
  const [requirement, ...others] = required.filter((item) => sameIdentity(item, after.fields));
  if (requirement === undefined || others.length > 0) {
    throw new InvalidStoredEvidence('Stored observation must match exactly one required feature.');
  }
  if (!('before' in raw)) return loadRun(directory, after, requirement);
  if (!isRecord(raw.before) || 'before' in raw.before) throw malformedEvidence();
  const prior = parseRun(raw.before, malformedEvidence);
  if (!sameIdentity(prior.fields, requirement)) throw malformedEvidence();
  const before = await loadRun(directory, prior, requirement);
  return { ...await loadRun(directory, after, requirement), before: { ...before, failureReason: before.observed } };
}
