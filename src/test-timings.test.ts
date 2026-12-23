import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import type { WorkExecutor } from './runners/work.js';
import { passingTest, registerModes, timings } from './test-timings.test.fixture.js';
import type { TestRunResult } from './types.js';
import { makeFixture } from './work-cli.test.fixture.js';

test('timings require parsed test counts and retain reported failures on exit zero', async (t) => {
  const fx = makeFixture(t, {
    'package.json': '{"type":"module"}',
    'pass.test.mjs': passingTest,
    'skip.test.mjs': "import test from 'node:test'; test.skip('skip', () => {});",
    'failure.test.mjs': "import test from 'node:test'; test('fails', () => { throw new Error('fixture failure'); });",
    'probe.mjs': "process.stdout.write('probe completed');",
    'report-failure.mjs': `import { spawnSync } from 'node:child_process';
spawnSync(process.execPath, ['--test', 'failure.test.mjs'], { stdio: 'inherit' });`,
  });
  const pack = await registerModes(fx, {
    behavior: { command: 'node --test pass.test.mjs' },
    skipped: { command: 'node --test skip.test.mjs' },
    probe: { command: 'node probe.mjs' },
    'dot-pass': { command: 'node --test --test-reporter=dot pass.test.mjs' },
    'dot-fail': { command: 'node --test --test-reporter=dot failure.test.mjs' },
    'missing-command': { command: 'svega-fixture-nonexistent-test-command' },
    failure: { command: 'node report-failure.mjs' },
  });
  const path = join(fx.stateDir(), 'test-timings.jsonl');
  const workExecutor: WorkExecutor = async (command, args, { cwd }) => {
    const line = [command, ...args].join(' ');
    const out = (exitCode: number, stdout: string, stderr = '') => ({
      exitCode, signal: null, timedOut: false, stdout: Buffer.from(stdout), stderr: Buffer.from(stderr), durationMs: 1,
    });
    const failFile = join(cwd, 'failure.test.mjs');
    const failUrl = pathToFileURL(failFile).href;
    if (line.includes('svega-fixture-nonexistent-test-command')) {
      return out(127, '', 'svega-fixture-nonexistent-test-command: command not found\n');
    }
    if (line.includes('probe.mjs')) return out(0, 'probe completed');
    if (line.includes('skip.test.mjs')) {
      return out(0, "TAP version 13\n# Subtest: skip\nok 1 - skip # SKIP\n  ---\n  duration_ms: 0.2\n  type: 'test'\n  ...\n1..1\n# tests 1\n# suites 0\n# pass 0\n# fail 0\n# cancelled 0\n# skipped 1\n# todo 0\n# duration_ms 1.0\n");
    }
    if (line.includes('--test-reporter=dot') && line.includes('pass.test.mjs')) return out(0, '.\n');
    if (line.includes('--test-reporter=dot') && line.includes('failure.test.mjs')) {
      return out(1, `X\n\nFailed tests:\n\n✖ fails (0.2ms)\n  Error: fixture failure\n      at TestContext.<anonymous> (${failUrl}:1:59)\n`);
    }
    if (line.includes('report-failure.mjs')) {
      return out(0, `TAP version 13\n# Subtest: fails\nnot ok 1 - fails\n  ---\n  duration_ms: 0.2\n  type: 'test'\n  location: '${failFile}:1:31'\n  failureType: 'testCodeFailure'\n  error: 'fixture failure'\n  code: 'ERR_TEST_FAILURE'\n  stack: |-\n    TestContext.<anonymous> (${failUrl}:1:59)\n  ...\n1..1\n# tests 1\n# suites 0\n# pass 0\n# fail 1\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1.0\n`);
    }
    return out(0, "TAP version 13\n# Subtest: passes\nok 1 - passes\n  ---\n  duration_ms: 0.2\n  type: 'test'\n  ...\n1..1\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1.0\n");
  };
  const run = (mode: string, ...flags: string[]) => fx.run(['test', '--mode', mode, '--json', ...flags], { workExecutor });
  const refused = await run('behavior');
  assert.equal(refused.code, 1);
  assert.match(refused.stdout + refused.stderr, /trust/i);
  assert.equal((await fx.run(['trust', 'add-source', pack])).code, 0);
  assert.equal((await run('behavior', '--dry-run')).code, 0);
  assert.equal((await run('missing')).code, 1);
  for (const result of [await run('skipped'), await run('behavior', '--affected', '--base', 'HEAD')]) {
    assert.equal(result.code, 0, result.stderr);
    assert.equal((JSON.parse(result.stdout) as TestRunResult).execution?.status, 'skipped');
  }
  for (const [mode, code] of [['probe', 0], ['dot-pass', 0], ['dot-fail', 1], ['missing-command', 127]] as const) {
    const result = await run(mode);
    assert.equal(result.code, code, result.stderr);
  }
  assert.equal(existsSync(path), false);

  const failure = await run('failure');
  assert.equal(failure.code, 0, failure.stderr);
  const report = JSON.parse(failure.stdout) as TestRunResult;
  assert.equal(report.status, 'pass');
  assert.equal(report.execution?.status, 'failure');
  if (process.platform !== 'win32') assert.deepEqual(timings(path).map(({ mode, status }) => [mode, status]), [['failure', 'fail']]);
});
