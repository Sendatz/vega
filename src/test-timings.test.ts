import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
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
  const run = (mode: string, ...flags: string[]) => fx.run(['test', '--mode', mode, '--json', ...flags]);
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
  assert.deepEqual(timings(path).map(({ mode, status }) => [mode, status]), [['failure', 'fail']]);
});
