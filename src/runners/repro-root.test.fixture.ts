import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type test from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';

export const BASE_SHA = 'a'.repeat(40);

export async function scratch(t: test.TestContext): Promise<string> {
  const root = resolveCacheRoot();
  await ensureDir(root);
  const dir = await mkdtemp(join(root, 'svega-repro-root-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

export function workspaceDigest(path: string): string {
  return createHash('sha256').update(path, 'utf8').digest('hex');
}
