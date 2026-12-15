import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { MAX_CAPTURE_BYTES, runReproCommand, type WorkExecResult } from './work.js';

const BASE_SHA = 'a'.repeat(40);
const TAP_PASS = 'TAP version 13\n# Subtest: adds\nok 1 - adds\n  ---\n  duration_ms: 0.5\n  ...\n1..1\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 10.5\n';
const PASS_EVIDENCE = { status: 'success', format: 'tap', total: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0 };

async function scratch(t: test.TestContext): Promise<string> {
  const root = resolveCacheRoot();
  await ensureDir(root);
  const dir = mkdtempSync(join(root, 'svega-repro-execution-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

type FakeResult = Partial<Omit<WorkExecResult, 'stdout' | 'stderr'>> & { readonly stdout?: string; readonly stderr?: string };

async function fake(t: test.TestContext, result: FakeResult) {
  const dir = await scratch(t);
  return runReproCommand({
    argv: ['fake'], cwd: dir, env: {}, timeoutMs: 1000, scratchRoot: join(dir, 'scratch'), baseSha: BASE_SHA, isolated: false,
    executor: async () => ({
      exitCode: 0, signal: null, timedOut: false, durationMs: 1, ...result,
      stdout: Buffer.from(result.stdout ?? ''), stderr: Buffer.from(result.stderr ?? ''),
    }),
  });
}

const rows: readonly (readonly [string, FakeResult, object])[] = [
  ['X1 exit 0 with a passing TAP report on stdout', { stdout: TAP_PASS }, PASS_EVIDENCE],
  ['X2 exit 1 with the same passing report', { exitCode: 1, stdout: TAP_PASS }, { ...PASS_EVIDENCE, status: 'failure' }],
  ['X3 exit 0 with the passing report on stderr', { stderr: TAP_PASS }, PASS_EVIDENCE],
  ['X4 no exit code after a timeout', { exitCode: null, signal: 'SIGTERM', timedOut: true, stdout: TAP_PASS }, { ...PASS_EVIDENCE, status: 'failure' }],
  ['X5 exit 0 but timed out', { timedOut: true, stdout: TAP_PASS }, { ...PASS_EVIDENCE, status: 'failure' }],
  ['X6 exit 0 with no output', {}, { status: 'unknown' }],
  ['X7 exit 127 from a missing command', { exitCode: 127, stderr: 'spawn nope ENOENT' }, { status: 'failure' }],
  ['X8 no exit code after a signal without a timeout', { exitCode: null, signal: 'SIGKILL', stdout: TAP_PASS }, { ...PASS_EVIDENCE, status: 'failure' }],
];

const TAP_FAIL = TAP_PASS.replace('ok 1 - adds', 'not ok 1 - adds').replace('# pass 1', '# pass 0').replace('# fail 0', '# fail 1');

test('runReproCommand classifies X10 classification uses the capped output', async (t) => {
  const padding = '\n'.repeat(MAX_CAPTURE_BYTES - Buffer.byteLength(TAP_PASS));
  const output = await fake(t, { stdout: TAP_PASS + padding + TAP_FAIL });
  assert.equal(output.stdoutTruncated, true);
  assert.deepEqual(output.execution, PASS_EVIDENCE);
});

for (const [name, result, expected] of rows) {
  test(`runReproCommand classifies ${name}`, async (t) => {
    const output = await fake(t, result);
    assert.deepEqual(output.execution, expected);
    assert.equal('execution' in output.run, false);
  });
}

test('runReproCommand does not count an empty extensionless Node entry as an executed test', async (t) => {
  const dir = await scratch(t);
  const cwd = join(dir, 'worktree');
  mkdirSync(join(cwd, 'checks'), { recursive: true });
  writeFileSync(join(cwd, 'checks', 'load'), '');
  writeFileSync(join(cwd, 'route.test.mjs'), "import test from 'node:test'; test('/health', () => {});\n");
  for (const reporter of ['tap', 'spec']) {
    const statusOf = async (entry: string) => {
      const output = await runReproCommand({
        argv: [process.execPath, '--test', `--test-reporter=${reporter}`, entry],
        cwd, env: process.env, timeoutMs: 30_000, scratchRoot: join(dir, 'scratch'), baseSha: BASE_SHA, isolated: false,
      });
      assert.equal(output.run.exitCode, 0);
      assert.equal('execution' in output.run, false);
      return output.execution.status;
    };
    assert.equal(await statusOf('checks/load'), 'unknown', reporter);
    assert.equal(await statusOf('route.test.mjs'), 'success', reporter);
  }
});
