import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_CAPTURE_BYTES } from './work.js';
import { fake, PASS_EVIDENCE, TAP_PASS, type FakeResult } from './repro-execution.test.fixture.js';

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
