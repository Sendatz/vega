import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';

import { join } from 'node:path';

import test from 'node:test';

import { ensureDir, resolveCacheRoot } from '../core/cache.js';

import { runGenericTest } from './generic.js';

export async function fixture(t: test.TestContext) {
  const root = resolveCacheRoot();
  await ensureDir(root);
  const dir = mkdtempSync(join(root, 'svega-generic-execution-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worktreeRoot = join(dir, 'repo');
  mkdirSync(join(worktreeRoot, 'checks'), { recursive: true });
  writeFileSync(join(worktreeRoot, 'checks', 'load'), '');
  writeFileSync(join(worktreeRoot, 'ok.test.mjs'), "import test from 'node:test'; test('adds', () => {});\n");
  writeFileSync(join(worktreeRoot, 'bad.test.mjs'), "import test from 'node:test'; test('breaks', () => { throw new Error('no'); });\n");
  const run = (command: string, extra: { trustStatus?: 'trusted' | 'untrusted'; dryRun?: boolean } = { trustStatus: 'trusted' }) =>
    runGenericTest({ worktreeRoot, mode: 'unit', spec: { command }, cacheRoot: join(dir, 'cache'), ...extra });
  return { run };
}
