import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { runTsJsTest } from './ts-js.js';

async function fixture(t: test.TestContext, files: Record<string, string>) {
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

test('J1 a passing node --test run is success with its counts', async (t) => {
  const paths = await fixture(t, { 'ok.test.mjs': "import test from 'node:test'; test('adds', () => {});\n" });
  const result = await runTsJsTest({ ...paths, mode: 'unit' });
  assert.equal(result.tool, 'node-test');
  assert.equal(result.status, 'pass', result.stderr);
  assert.equal(result.execution?.status, 'success');
  assert.equal(result.execution?.total, 1);
  assert.equal(result.execution?.passed, 1);
});

test('J2 a failing node --test run is failure', async (t) => {
  const paths = await fixture(t, { 'bad.test.mjs': "import test from 'node:test'; test('breaks', () => { throw new Error('no'); });\n" });
  const result = await runTsJsTest({ ...paths, mode: 'unit' });
  assert.equal(result.status, 'fail');
  assert.equal(result.execution?.status, 'failure');
});

test('J3 an empty extensionless file selected with --file is unknown', async (t) => {
  const paths = await fixture(t, { 'checks/load': '' });
  const result = await runTsJsTest({ ...paths, mode: 'unit', file: 'checks/load' });
  assert.equal(result.status, 'pass', result.stderr);
  assert.deepEqual(result.execution, { status: 'unknown', format: 'tap', total: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0 });
});

test('J4 a refused isolated run is not-run', async (t) => {
  const paths = await fixture(t, {});
  const result = await runTsJsTest({ ...paths, mode: 'unit', isolated: true });
  assert.equal(result.status, 'error');
  assert.deepEqual(result.execution, { status: 'not-run' });
});
