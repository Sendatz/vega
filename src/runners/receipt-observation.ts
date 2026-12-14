import type { FeatureArtifactBytes, FeatureIdentity, FeatureRecord, FeatureRequirement } from '../core/feature-receipt.js';
import { readBlob, readText, writeBlob, type ReceiptStore } from './receipt-files.js';

type Run = Omit<FeatureRecord, 'before'>;
type Fields = Readonly<Record<string, unknown>>;

function malformed(): Error {
  return new Error('Stored receipt is malformed.');
}

function isRecord(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') throw malformed();
  return value;
}

function isDigest(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function metadata(run: Run | Fields) {
  const { exitCode, stdoutSha256, stderrSha256 } = run;
  if (typeof exitCode !== 'number' || !Number.isSafeInteger(exitCode)
    || !isDigest(stdoutSha256) || !isDigest(stderrSha256)) throw malformed();
  return {
    featureId: text(run.featureId), driverId: text(run.driverId),
    ...('scenario' in run ? { scenario: text(run.scenario) } : {}),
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

function parseRun(raw: Fields) {
  if (!Array.isArray(raw.artifacts)) throw malformed();
  const artifacts: readonly unknown[] = raw.artifacts;
  return { fields: metadata(raw), observed: raw.observed, artifacts };
}

async function loadRun(
  directory: string, run: ReturnType<typeof parseRun>, { expected, command }: FeatureRequirement,
): Promise<Run> {
  const observed = await readText(directory, run.observed);
  const artifacts: FeatureArtifactBytes[] = [];
  for (const item of run.artifacts) {
    if (!isRecord(item)) throw malformed();
    artifacts.push({ path: text(item.path), bytes: await readBlob(directory, item.ref) });
  }
  return { ...run.fields, expected, command, observed, artifacts };
}

export async function loadRecord(
  directory: string, raw: unknown, required: readonly FeatureRequirement[],
): Promise<FeatureRecord> {
  if (!isRecord(raw)) throw malformed();
  const after = parseRun(raw);
  const [requirement, ...others] = required.filter((item) => sameIdentity(item, after.fields));
  if (requirement === undefined || others.length > 0) {
    throw new Error('Stored observation must match exactly one required feature.');
  }
  if (!('before' in raw)) return loadRun(directory, after, requirement);
  if (!isRecord(raw.before) || 'before' in raw.before) throw malformed();
  const prior = parseRun(raw.before);
  if (!sameIdentity(prior.fields, requirement)) throw malformed();
  const before = await loadRun(directory, prior, requirement);
  return { ...await loadRun(directory, after, requirement), before: { ...before, failureReason: before.observed } };
}
