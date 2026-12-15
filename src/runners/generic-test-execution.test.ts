import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { runGenericTest } from './generic.js';

async function fixture(t: test.TestContext) {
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

const node = JSON.stringify(process.execPath);

test('G1 a passing Node TAP run is success with its counts', async (t) => {
  const result = await (await fixture(t)).run(`${node} --test --test-reporter=tap ok.test.mjs`);
  assert.equal(result.status, 'pass');
  assert.deepEqual(result.execution, { status: 'success', format: 'tap', total: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0 });
});

test('G2 a failing Node TAP run is failure', async (t) => {
  const result = await (await fixture(t)).run(`${node} --test --test-reporter=tap bad.test.mjs`);
  assert.equal(result.status, 'fail');
  assert.equal(result.execution?.status, 'failure');
});

test('G3 an empty extensionless entry run with the spec reporter is unknown', async (t) => {
  const result = await (await fixture(t)).run(`${node} --test --test-reporter=spec checks/load`);
  assert.equal(result.status, 'pass');
  assert.deepEqual(result.execution, { status: 'unknown', format: 'node-spec', total: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0 });
});

test('G4 a shell startup failure is not-run', async (t) => {
  const result = await (await fixture(t)).run('printf "invalid"\0');
  assert.equal(result.status, 'error');
  assert.deepEqual(result.execution, { status: 'not-run' });
});

test('G5 an untrusted repository is not-run', async (t) => {
  const result = await (await fixture(t)).run('true', { trustStatus: 'untrusted' });
  assert.equal(result.status, 'error');
  assert.deepEqual(result.execution, { status: 'not-run' });
});

test('G6 a dry run is not-run', async (t) => {
  const result = await (await fixture(t)).run('true', { trustStatus: 'trusted', dryRun: true });
  assert.equal(result.status, 'pass');
  assert.deepEqual(result.execution, { status: 'not-run' });
});

test('G7 exit 0 without any report is unknown', async (t) => {
  const result = await (await fixture(t)).run('true');
  assert.equal(result.status, 'pass');
  assert.deepEqual(result.execution, { status: 'unknown' });
});

test('G8 exit 3 without any report is failure', async (t) => {
  const result = await (await fixture(t)).run('exit 3');
  assert.equal(result.status, 'fail');
  assert.deepEqual(result.execution, { status: 'failure' });
});
