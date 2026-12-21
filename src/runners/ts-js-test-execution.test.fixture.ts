import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';

import { join } from 'node:path';

import test from 'node:test';

import { ensureDir, resolveCacheRoot } from '../core/cache.js';

export async function fixture(t: test.TestContext, files: Record<string, string>) {
  const root = resolveCacheRoot();
  await ensureDir(root);
  const dir = mkdtempSync(join(root, 'svega-tsjs-execution-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worktreeRoot = join(dir, 'repo');
  mkdirSync(join(worktreeRoot, 'checks'), { recursive: true });
  writeFileSync(join(worktreeRoot, 'package.json'), '{"type":"module"}\n');
  for (const [name, text] of Object.entries(files)) writeFileSync(join(worktreeRoot, name), text);
  return { worktreeRoot, cacheRoot: join(dir, 'cache') };
}
