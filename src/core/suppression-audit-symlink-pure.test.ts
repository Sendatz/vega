import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { RawCheckOutput } from '../types.js';
import { runSuppressionAudit } from './suppression-audit.js';

const suppressed = '// @ts-ignore\n/* eslint-disable */\nexport const x = 1;\n';

function fixture(t: TestContext): { readonly root: string; readonly worktree: string; readonly outside: string } {
  const root = mkdtempSync(join(tmpdir(), 'svega-suppression-symlink-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const worktree = join(root, 'worktree');
  const outside = join(root, 'outside');
  mkdirSync(join(worktree, 'src'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(worktree, 'src', 'real.ts'), suppressed);
  writeFileSync(join(outside, 'secret.ts'), suppressed);
  return { root, worktree, outside };
}

function audit(worktreeRoot: string, ...files: readonly string[]): Promise<RawCheckOutput> {
  const changedLines = new Map(files.map((file) => [file, [{ start: 1, end: 5 }]]));
  return runSuppressionAudit({ worktreeRoot, scope: { baseRef: 'main', baseSha: 'base', changedFiles: files, changedLines } });
}

function assertDetected(result: RawCheckOutput): void {
  assert.equal(result.error, undefined);
  assert.deepEqual(result.findings.map(({ file, line, ruleId }) => [file, line, ruleId]), [
    ['src/real.ts', 1, '@ts-ignore'],
    ['src/real.ts', 2, 'eslint-disable'],
  ]);
}

test('skips files reached through a parent directory symlink that leaves the worktree', async (t) => {
  const { worktree, outside } = fixture(t);
  symlinkSync(outside, join(worktree, 'sub'), 'junction');
  assertDetected(await audit(worktree, 'sub/secret.ts', 'src/real.ts'));
});

test('skips direct file symlinks to targets outside and inside the worktree', async (t) => {
  const { worktree, outside } = fixture(t);
  symlinkSync(join(outside, 'secret.ts'), join(worktree, 'outside.ts'));
  symlinkSync(join(worktree, 'src', 'real.ts'), join(worktree, 'inside.ts'));
  assertDetected(await audit(worktree, 'outside.ts', 'inside.ts', 'src/real.ts'));
});

test('skips dangling, looping, and non-directory paths without failing the audit', async (t) => {
  const { root, worktree } = fixture(t);
  symlinkSync(join(root, 'missing.ts'), join(worktree, 'dangling.ts'));
  symlinkSync(join(root, 'missing'), join(worktree, 'gone'), 'junction');
  symlinkSync(join(worktree, 'loop-b'), join(worktree, 'loop-a'), 'junction');
  symlinkSync(join(worktree, 'loop-a'), join(worktree, 'loop-b'), 'junction');
  assertDetected(await audit(worktree, 'dangling.ts', 'gone/a.ts', 'loop-a/a.ts', 'src/real.ts/a.ts', 'src/real.ts'));
});

test('detects suppressions when the worktree root is itself a symlink', async (t) => {
  const { root, worktree } = fixture(t);
  const alias = join(root, 'alias');
  symlinkSync(worktree, alias, 'junction');
  assertDetected(await audit(alias, 'src/real.ts'));
});

test('reports nothing when the worktree root is missing', async (t) => {
  const { root } = fixture(t);
  const result = await audit(join(root, 'absent'), 'src/real.ts');
  assert.equal(result.error, undefined);
  assert.deepEqual(result.findings, []);
});
