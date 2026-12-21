import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type test from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { runReproCommand, type WorkExecResult } from './work.js';

export const BASE_SHA = 'a'.repeat(40);
export const TAP_PASS = 'TAP version 13\n# Subtest: adds\nok 1 - adds\n  ---\n  duration_ms: 0.5\n  ...\n1..1\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 10.5\n';
export const PASS_EVIDENCE = { status: 'success', format: 'tap', total: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0 };

export async function scratch(t: test.TestContext): Promise<string> {
  const root = resolveCacheRoot();
  await ensureDir(root);
  const dir = mkdtempSync(join(root, 'svega-repro-execution-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export type FakeResult = Partial<Omit<WorkExecResult, 'stdout' | 'stderr'>> & { readonly stdout?: string; readonly stderr?: string };

export async function fake(t: test.TestContext, result: FakeResult) {
  const dir = await scratch(t);
  return runReproCommand({
    argv: ['fake'], cwd: dir, env: {}, timeoutMs: 1000, scratchRoot: join(dir, 'scratch'), baseSha: BASE_SHA, isolated: false,
    executor: async () => ({
      exitCode: 0, signal: null, timedOut: false, durationMs: 1, ...result,
      stdout: Buffer.from(result.stdout ?? ''), stderr: Buffer.from(result.stderr ?? ''),
    }),
  });
}
