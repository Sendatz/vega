import { createHash } from 'node:crypto';
import { link, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { ensureDir, readJsonIfExists } from './cache.js';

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

async function listIds(path: string): Promise<string[]> {
  try {
    return (await readdir(path)).map((name) => {
      const id = name.replace(/\.json$/, '');
      if (name !== `${id}.json` || !SHA256.test(id)) throw new Error(`Corrupt automation hold store: ${join(path, name)}`);
      return id;
    }).sort();
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return [];
    throw error;
  }
}

function holdPath(dir: string, id: string): string {
  return join(dir, 'holds', `${id}.json`);
}

async function readHold(dir: string, id: string): Promise<AutomationHold | undefined> {
  const path = holdPath(dir, id);
  const stored = await readJsonIfExists(path);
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

export async function recordAutomationHold(dir: string, incident: AutomationIncident): Promise<AutomationHold> {
  const parsed = parseIncident(incident);
  if (parsed === undefined) throw new Error('Invalid automation incident');
  const hold = toHold(parsed);
  if (await publish(holdPath(dir, hold.id), hold)) return hold;
  return requireHold(dir, hold.id);
}

export async function listAutomationHolds(dir: string): Promise<readonly AutomationHold[]> {
  const ids = await listIds(join(dir, 'holds'));
  return Promise.all(ids.map((id) => requireHold(dir, id)));
}
