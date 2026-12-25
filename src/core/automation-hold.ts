import { createHash } from 'node:crypto';
import { link, lstat, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { ensureDir, isDefinitelyMissingPath, readJsonIfExists } from './cache.js';

const REASONS = ['ci', 'feature', 'release', 'missing-proof'] as const;

export interface AutomationIncident {
  readonly featureId: string;
  readonly revision: string;
  readonly reason: (typeof REASONS)[number];
  readonly policyDigest: string;
}

export interface AutomationHold extends AutomationIncident {
  readonly id: string;
}

const SHA256 = /^[0-9a-f]{64}$/;
const GIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

function parseIncident(value: unknown): AutomationIncident | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { featureId, revision, reason, policyDigest } = value as Record<string, unknown>;
  const known = REASONS.find((candidate) => candidate === reason);
  if (typeof featureId !== 'string' || featureId === '' || featureId.trim() !== featureId) return undefined;
  if (typeof revision !== 'string' || !GIT_SHA.test(revision)) return undefined;
  if (typeof policyDigest !== 'string' || !SHA256.test(policyDigest)) return undefined;
  if (known === undefined) return undefined;
  return { featureId, revision, reason: known, policyDigest };
}

function toHold(incident: AutomationIncident): AutomationHold {
  const { featureId, revision, reason, policyDigest } = incident;
  const id = createHash('sha256').update(JSON.stringify([featureId, revision, reason, policyDigest])).digest('hex');
  return { id, featureId, revision, reason, policyDigest };
}

function uniqueHolds(holds: readonly AutomationHold[]): readonly AutomationHold[] {
  const byId = new Map(holds.map((hold) => [hold.id, hold]));
  return [...byId.values()].sort((a, b) => a.id < b.id ? -1 : 1);
}

function toBatch(incidents: readonly AutomationIncident[]): { readonly id: string; readonly holds: readonly AutomationHold[] } {
  const holds = uniqueHolds(incidents.map(toHold));
  const id = createHash('sha256').update(JSON.stringify(holds.map((hold) => hold.id))).digest('hex');
  return { id, holds };
}

async function publish(path: string, value: unknown): Promise<boolean> {
  const parent = dirname(path);
  await ensureDir(parent);
  const temporary = await mkdtemp(join(dirname(parent), '.svega-hold-'));
  const file = join(temporary, 'value.json');
  try {
    await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    // link publishes a complete file and, unlike rename, never replaces an existing one.
    await link(file, path);
    return true;
  } catch (error) {
    if (hasCode(error, 'EEXIST')) return false;
    throw error;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

function corruptStore(detail: string): Error {
  return new Error(`Corrupt automation hold store: ${detail}`);
}

async function lstatIfExists(path: string) {
  if (isDefinitelyMissingPath(path)) return undefined;
  return lstat(path).catch((error: unknown) => {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  });
}

async function isStoreDirectory(path: string): Promise<boolean> {
  // lstat follows a symlink named with a trailing separator, which resolve drops.
  const stats = await lstatIfExists(resolve(path));
  if (stats === undefined) return false;
  if (!stats.isDirectory()) throw corruptStore(path);
  return true;
}

async function requireStoreDirectories(dir: string): Promise<void> {
  for (const path of [dir, join(dir, 'holds'), join(dir, 'resolutions'), join(dir, 'batches')]) await isStoreDirectory(path);
}

async function readStored(path: string): Promise<unknown> {
  const stats = await lstatIfExists(path);
  if (stats !== undefined && !stats.isFile()) throw corruptStore(path);
  return readJsonIfExists(path);
}

async function listIds(path: string): Promise<string[]> {
  if (!await isStoreDirectory(path)) return [];
  return (await readdir(path, { withFileTypes: true })).map((entry) => {
    const id = entry.name.replace(/\.json$/, '');
    if (entry.name !== `${id}.json` || !SHA256.test(id) || !entry.isFile()) throw corruptStore(join(path, entry.name));
    return id;
  }).sort();
}

function holdPath(dir: string, id: string): string {
  return join(dir, 'holds', `${id}.json`);
}

async function readHold(dir: string, id: string): Promise<AutomationHold | undefined> {
  const path = holdPath(dir, id);
  const stored = await readStored(path);
  if (stored === undefined) return undefined;
  const incident = parseIncident(stored);
  const hold = incident && toHold(incident);
  if (hold?.id !== id || (stored as Record<string, unknown>).id !== id) {
    throw new Error(`Corrupt automation hold: ${path}`);
  }
  return hold;
}

async function requireHold(dir: string, id: string): Promise<AutomationHold> {
  const hold = await readHold(dir, id);
  if (hold === undefined) throw new Error(`No automation hold: ${id}`);
  return hold;
}

function resolutionPath(dir: string, id: string): string {
  return join(dir, 'resolutions', `${id}.json`);
}

function isFilled(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function isIsoInstant(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

async function isResolved(dir: string, id: string): Promise<boolean> {
  const path = resolutionPath(dir, id);
  const stored = await readStored(path);
  if (stored === undefined) return false;
  const audit = typeof stored === 'object' && stored !== null ? stored as Record<string, unknown> : {};
  if (audit.id !== id || !isFilled(audit.operator) || !isFilled(audit.note) || !isIsoInstant(audit.resolvedAt)) {
    throw new Error(`Corrupt automation hold resolution: ${path}`);
  }
  return true;
}

async function rejectOrphanedResolution(dir: string, id: string): Promise<void> {
  // The resolution is read first: it is written after its hold, so a concurrent writer cannot look orphaned.
  if (await isResolved(dir, id) && await readHold(dir, id) === undefined) {
    throw corruptStore(`no hold for resolution ${id}`);
  }
}

async function readListedHold(dir: string, id: string): Promise<AutomationHold> {
  const hold = await readHold(dir, id);
  if (hold === undefined) throw corruptStore(`missing ${holdPath(dir, id)}`);
  return hold;
}

function batchPath(dir: string, id: string): string {
  return join(dir, 'batches', `${id}.json`);
}

async function readListedBatch(dir: string, id: string): Promise<readonly AutomationHold[]> {
  const path = batchPath(dir, id);
  const stored = await readStored(path);
  const members: readonly unknown[] = typeof stored === 'object' && stored !== null && 'holds' in stored && Array.isArray(stored.holds)
    ? stored.holds : [];
  const batch = toBatch(members.flatMap((member) => parseIncident(member) ?? []));
  if (batch.id !== id || batch.holds.length < 2 || JSON.stringify(stored) !== JSON.stringify(batch)) throw corruptStore(path);
  return batch.holds;
}

async function readBatchedHolds(dir: string): Promise<readonly AutomationHold[]> {
  const ids = await listIds(join(dir, 'batches'));
  return (await Promise.all(ids.map((id) => readListedBatch(dir, id)))).flat();
}

async function requireListedResolution(dir: string, id: string): Promise<void> {
  if (!await isResolved(dir, id)) throw corruptStore(`missing ${resolutionPath(dir, id)}`);
}

export async function recordAutomationHold(dir: string, incident: AutomationIncident): Promise<AutomationHold> {
  const parsed = parseIncident(incident);
  if (parsed === undefined) throw new Error('Invalid automation incident');
  const hold = toHold(parsed);
  await requireStoreDirectories(dir);
  await rejectOrphanedResolution(dir, hold.id);
  if (!await publish(holdPath(dir, hold.id), hold)) await requireHold(dir, hold.id);
  if (await isResolved(dir, hold.id)) throw new Error(`Automation hold already resolved: ${hold.id}`);
  return hold;
}

export async function publishHoldBatch(dir: string, incidents: readonly AutomationIncident[]): Promise<void> {
  const batch = toBatch(incidents.flatMap((incident) => parseIncident(incident) ?? []));
  if (batch.holds.length < 2) return;
  await requireStoreDirectories(dir);
  if (!await publish(batchPath(dir, batch.id), batch)) await readListedBatch(dir, batch.id);
}

export async function readAutomationHoldSnapshot(
  dir: string,
): Promise<{ readonly active: readonly AutomationHold[]; readonly resolved: readonly AutomationHold[] }> {
  await isStoreDirectory(dir);
  // One snapshot, resolutions first: a later resolution must not hide a hold whose successor was not enumerated.
  // Each resolution is written after its hold, so this order also cannot make a concurrent writer look orphaned.
  const resolved = new Set(await listIds(join(dir, 'resolutions')));
  await Promise.all([...resolved].map((id) => requireListedResolution(dir, id)));
  const recorded = await Promise.all((await listIds(join(dir, 'holds'))).map((id) => readListedHold(dir, id)));
  const held = new Set(recorded.map((hold) => hold.id));
  const orphan = [...resolved].find((id) => !held.has(id));
  if (orphan !== undefined) throw corruptStore(`no hold for resolution ${orphan}`);
  const holds = uniqueHolds([...recorded, ...await readBatchedHolds(dir)]);
  return {
    active: holds.filter((hold) => !resolved.has(hold.id)),
    resolved: holds.filter((hold) => resolved.has(hold.id)),
  };
}

export async function listAutomationHolds(dir: string): Promise<readonly AutomationHold[]> {
  return (await readAutomationHoldSnapshot(dir)).active;
}

export async function resolveAutomationHold(dir: string, id: string, operator: string, note: string): Promise<void> {
  if (!isFilled(operator) || !isFilled(note)) throw new Error('Resolving a hold needs an operator and a note');
  if (!SHA256.test(id)) throw new Error(`No automation hold: ${id}`);
  await requireStoreDirectories(dir);
  const recorded = await readHold(dir, id);
  const batched = await readBatchedHolds(dir);
  const hold = recorded ?? batched.find((member) => member.id === id);
  if (hold === undefined) throw new Error(`No automation hold: ${id}`);
  if (recorded === undefined) await recordAutomationHold(dir, hold);
  const audit = { id, operator, note, resolvedAt: new Date().toISOString() };
  if (!await publish(resolutionPath(dir, id), audit)) throw new Error(`Automation hold already resolved: ${id}`);
}
