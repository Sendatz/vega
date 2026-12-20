import { mkdir, mkdtemp, rm } from 'node:fs/promises';

import { homedir } from 'node:os';

import { join } from 'node:path';

import type { TestContext } from 'node:test';

export const manifest = { version: 1, id: 'release', name: 'Release', scope: 'org' } as const;

export async function disposableDir(t: TestContext): Promise<string> {
  const cache = process.env.SVEGA_CACHE_DIR || join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'svega');
  await mkdir(cache, { recursive: true });
  const dir = await mkdtemp(join(cache, 'policy-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
