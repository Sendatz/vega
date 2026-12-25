import { createHash } from 'node:crypto';
import type { PathLike } from 'node:fs';
import fsPromises, { mkdtemp, readdir, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { ensureDir, resolveCacheRoot } from './cache.js';
import type { AutomationHold, AutomationIncident } from './automation-hold.js';

export const cart: AutomationIncident = {
  featureId: 'cart', revision: 'a'.repeat(40), reason: 'ci', policyDigest: 'b'.repeat(64),
};
export const search: AutomationIncident = { ...cart, featureId: 'search' };
export const invalid: AutomationIncident = { ...cart, featureId: ' bad' };
export const plan = [cart, search];

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function held(incident: AutomationIncident): AutomationHold {
  const { featureId, revision, reason, policyDigest } = incident;
  return { id: digest([featureId, revision, reason, policyDigest]), ...incident };
}

export function sorted(incidents: readonly AutomationIncident[]): AutomationHold[] {
  return incidents.map(held).sort((a, b) => a.id < b.id ? -1 : 1);
}

export const batchName = `${digest(sorted(plan).map(({ id }) => id))}.json`;
export const recordPath = (kind: string, incident: AutomationIncident) => join(kind, `${held(incident).id}.json`);

export async function store(t: TestContext): Promise<string> {
  const parent = resolveCacheRoot();
  await ensureDir(parent);
  const root = await mkdtemp(join(parent, 'svega-hold-batch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return join(root, 'holds-store');
}

export async function tree(dir: string): Promise<string[]> {
  return (await readdir(dirname(dir), { recursive: true })).sort();
}

export async function withFailedLinks<T>(t: TestContext, failed: readonly string[], run: () => Promise<T>): Promise<T> {
  const original = fsPromises.link;
  const mocked = t.mock.method(fsPromises, 'link', async (from: PathLike, to: PathLike) => {
    if (failed.some((part) => String(to).includes(part))) {
      throw Object.assign(new Error('publication failure'), { code: 'EIO' });
    }
    return original(from, to);
  });
  syncBuiltinESMExports();
  try {
    return await run();
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
}
