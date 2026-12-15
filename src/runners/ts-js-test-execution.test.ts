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

const PASSING_TAP = 'TAP version 13\n# Subtest: adds\nok 1 - adds\n  ---\n  duration_ms: 0.5\n  ...\n1..1\n# tests 1\n# suites 0\n'
  + '# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1.5\n';

function runnerStub(worktreeRoot: string, body: string): void {
  mkdirSync(join(worktreeRoot, 'node_modules', 'jest', 'bin'), { recursive: true });
  writeFileSync(join(worktreeRoot, 'node_modules', 'jest', 'package.json'), '{"name":"jest","version":"0.0.0"}\n');
  writeFileSync(join(worktreeRoot, 'node_modules', 'jest', 'bin', 'jest.js'), body);
}

async function withPath<T>(path: string, run: () => Promise<T>): Promise<T> {
  const saved = process.env.PATH;
  process.env.PATH = path;
  try {
    return await run();
  } finally {
    if (saved === undefined) delete process.env.PATH;
    else process.env.PATH = saved;
  }
}

test('J5 a test runner that cannot be launched is not-run, not a test failure', async (t) => {
  const paths = await fixture(t, {});
  writeFileSync(join(paths.worktreeRoot, 'package.json'), '{"type":"module","scripts":{"test":"node --test"}}\n');
  const emptyBin = join(paths.worktreeRoot, '..', 'empty-bin');
  mkdirSync(emptyBin);
  const result = await withPath(emptyBin, () => runTsJsTest({ ...paths, mode: 'unit', packageManager: 'npm' }));
  assert.equal(result.tool, 'generic-test');
  assert.equal(result.status, 'error');
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.execution, { status: 'not-run' });
});

test('J6 a launched runner that reports a pass but exits non-zero is failure', async (t) => {
  const paths = await fixture(t, {});
  runnerStub(paths.worktreeRoot, `process.stdout.write(${JSON.stringify(PASSING_TAP)}); process.exitCode = 3;\n`);
  const result = await runTsJsTest({ ...paths, mode: 'unit' });
  assert.equal(result.tool, 'jest');
  assert.equal(result.status, 'fail');
  assert.equal(result.exitCode, 3);
  assert.deepEqual(result.execution, { status: 'failure', format: 'tap', total: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0 });
});

test('J7 a launched runner that prints nothing and exits 1 is failure, not not-run', async (t) => {
  const paths = await fixture(t, {});
  runnerStub(paths.worktreeRoot, 'process.exitCode = 1;\n');
  const result = await runTsJsTest({ ...paths, mode: 'unit' });
  assert.equal(result.tool, 'jest');
  assert.equal(result.status, 'fail');
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.execution, { status: 'failure' });
});

test('an explicit TypeScript test file runs alone beside a failing discovery decoy', async (t) => {
  const paths = await fixture(t, {
    'checks/real.cjs': "require('node:test')('selected test passes', () => require('node:assert/strict').equal(1 + 1, 2));\n",
    'checks/load': '',
    'checks/decoy.test.cjs': "require('node:test')('discovery decoy fails', () => { throw new Error('decoy'); });\n",
  });
  const selected = await runTsJsTest({ ...paths, mode: 'unit', file: 'checks/real.cjs' });
  assert.equal(selected.status, 'pass', selected.stderr);
  assert.equal(selected.execution?.status, 'success');
  assert.equal(selected.execution?.total, 1);
  assert.equal(selected.execution?.passed, 1);

  const loadOnly = await runTsJsTest({ ...paths, mode: 'unit', file: 'checks/load' });
  assert.equal(loadOnly.execution?.status, 'unknown');

  const discovered = await runTsJsTest({ ...paths, mode: 'unit' });
  assert.equal(discovered.status, 'fail');
  assert.equal(discovered.execution?.status, 'failure');
});
