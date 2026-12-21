import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { VerifyDriverSpec } from '../types.js';
import { runFeature } from './feature-run.js';
import { entry, exitReason, fixture, setupFeatureRunEnv } from './feature-run.test.fixture.js';

setupFeatureRunEnv();

for (const operation of ['baseline', 'change'] as const) {
  test(`${operation} exercises the selected commit once and retains the feature evidence`, async (t) => {
    const input = await fixture(t);
    const baseline = operation === 'baseline';
    const oracle = baseline ? input.oracle : { expected: false };
    const result = await runFeature({ ...input, operation, oracle });
    const value = baseline ? 'null' : 'false';

    assert.equal(result.status, baseline ? 'fail' : 'pass');
    assert.deepEqual(result.reasons, baseline ? [exitReason] : []);
    assert.equal(result.expected, false);
    assert.equal(result.observed, baseline ? null : false);
    assert.equal(result.steps.exercise?.exitCode, baseline ? 1 : 0);
    if (baseline) assert.equal(result.reproduced, true);
    else assert.equal('reproduced' in result, false);
    assert.ok(result.workdir && result.port);
    assert.equal(dirname(result.workdir), input.runDir);
    assert.equal(await readFile(input.calls, 'utf8'), JSON.stringify([
      value, input.baseSha, input.headSha, entry.id, entry.scenario, join(result.workdir, 'work'), String(result.port), process.env.PATH,
    ]) + '\n');
    assert.equal(await readFile(join(result.workdir, 'evidence', 'observed.json'), 'utf8'), value);
    assert.deepEqual(result.artifacts, [{ path: 'observed.json', sha256: createHash('sha256').update(value).digest('hex') }]);
  });
}

test('a passing baseline keeps null and omits reproduction', async (t) => {
  const input = await fixture(t, { exercise: 'node exercise.cjs accept' });
  const result = await runFeature({ ...input, oracle: { expected: null, before: { value: false } } });
  assert.equal(result.status, 'pass');
  assert.equal(result.expected, null);
  assert.equal(result.observed, null);
  assert.equal('reproduced' in result, false);
});

const modifyCheckout = "node -e \"require('node:fs').writeFileSync('value', 'edited')\"";
const modified = 'Driver modified the target worktree checkout under test.';

test('checkout modification alone fails an otherwise passing change', async (t) => {
  const input = await fixture(t, { teardown: modifyCheckout });
  const result = await runFeature({ ...input, operation: 'change', oracle: { expected: false } });
  assert.equal(result.status, 'fail');
  assert.equal(result.steps.exercise?.exitCode, 0);
  assert.equal(result.observed, false);
  assert.deepEqual(result.reasons, [modified]);
  assert.equal('reproduced' in result, false);
});

const extraFailures: readonly [string, Partial<VerifyDriverSpec>, string][] = [
  ['missing evidence', { evidenceGlob: ['required.log'] }, 'Required artifact is absent: required.log'],
  ['teardown failure', { teardown: "node -e \"process.stderr.write('busy'); process.exitCode = 3\"" }, 'Teardown exited with 3: busy'],
  ['checkout change', { teardown: modifyCheckout }, modified],
];

for (const [problem, commands, reason] of extraFailures) {
  test(`a matched before observation with ${problem} does not count as reproduction`, async (t) => {
    const input = await fixture(t, commands);
    const result = await runFeature(input);
    assert.equal(result.status, 'fail');
    assert.equal(result.observed, null);
    assert.deepEqual(result.reasons, [exitReason, reason]);
    assert.equal('reproduced' in result, false);
    assert.equal(await readFile(join(input.repoRoot, 'value'), 'utf8'), 'false');
  });
}
