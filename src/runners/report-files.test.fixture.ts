import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';

import { tmpdir } from 'node:os';

import { dirname, join } from 'node:path';

import type { TestContext } from 'node:test';

import { ensureDir, resolveCacheRoot } from '../core/cache.js';

import { workspaceFiles } from './report-files.js';

export function fixture(t: TestContext): { readonly root: string; readonly outside: string } {
  const base = mkdtempSync(join(tmpdir(), 'svega-report-files-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'root');
  const outside = join(base, 'outside');
  mkdirSync(root);
  mkdirSync(outside);
  return { root, outside };
}

export function file(path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '');
  return path;
}

export async function cacheFixture(t: TestContext): Promise<{ readonly root: string; readonly outside: string }> {
  const cache = resolveCacheRoot();
  await ensureDir(cache);
  const base = mkdtempSync(join(cache, 'svega-report-files-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'root');
  const outside = join(base, 'outside');
  mkdirSync(root);
  mkdirSync(outside);
  return { root, outside };
}

export function osSeesFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function directoryProof(cwd: string, root: string = cwd): boolean {
  return workspaceFiles({ cwd, root }).noMultilineChildren();
}
