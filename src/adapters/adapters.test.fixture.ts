import { mkdtemp, rm } from 'node:fs/promises';

import { join } from 'node:path';

import type { TestContext } from 'node:test';

import { ensureDir, resolveCacheRoot } from '../core/cache.js';

export async function fixture(t: TestContext): Promise<string> {
  const cache = resolveCacheRoot();
  await ensureDir(cache);
  const root = await mkdtemp(join(cache, 'adapters-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
