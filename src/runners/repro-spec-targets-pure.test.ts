import assert from 'node:assert/strict';

import { test } from 'node:test';

import { evidence, SAMPLE_DIGEST, SAMPLE_FAILURE, SAMPLE_FAILURE_24, SAMPLE_PASS, targets } from './repro-spec-targets.test.fixture.js';

test('uses full complete evidence for Node 22 and Node 24 flat spec samples', () => {
  const oldEvidence = evidence(SAMPLE_FAILURE, 1);
  assert.equal(oldEvidence.status, 'failure');
  assert.deepEqual(targets(SAMPLE_FAILURE, oldEvidence, () => false, SAMPLE_DIGEST), ['answer is 42']);

  const modernEvidence = evidence(SAMPLE_FAILURE_24, 1);
  assert.equal(modernEvidence.status, 'failure');
  assert.deepEqual(targets(SAMPLE_FAILURE_24, modernEvidence, () => false, SAMPLE_DIGEST), ['answer is 42']);
});

test('accepts the smallest complete one-test report', () => {
  const output = '✔ one (1ms)\nℹ tests 1\nℹ suites 0\nℹ pass 1\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\nℹ duration_ms 2\n';
  const execution = evidence(output, 0);
  assert.equal(execution.status, 'success');
  assert.deepEqual(targets(output, execution, () => false, undefined), ['one']);
});

test('accepts genuine extra passing tests while excluding skipped and file points', () => {
  const output = SAMPLE_FAILURE.replace('ℹ tests 3', 'ℹ tests 4')
    .replace('ℹ pass 1', 'ℹ pass 2')
    .replace('ℹ skipped 1', 'ℹ skipped 1')
    .replace('✔ first #a \\ name (0.049417ms)', '✔ first #a \\ name (0.049417ms)\n✔ extra test (0.02ms)');
  const run = evidence(output, 1);
  assert.deepEqual(targets(output, run, () => false, SAMPLE_DIGEST), ['answer is 42']);
  const green = SAMPLE_PASS;
  assert.deepEqual(targets(green, evidence(green, 0), (name: string) => name === 'answer is 42', undefined), undefined);
});

test('rejects mismatched, repeated, malformed, truncated, nested, and duplicated reports', () => {
  const failures = [
    SAMPLE_FAILURE.replace('✖ answer is 42 (0.570708ms)\n  AssertionError', '✖ other (0.570708ms)\n  AssertionError'),
    SAMPLE_FAILURE.replace('ℹ pass 1', 'ℹ pass 2'),
    SAMPLE_FAILURE.replace('AssertionError [ERR_ASSERTION]', 'Error'),
    SAMPLE_FAILURE.replace('test at sample.cjs:2:1\n', ''),
    SAMPLE_FAILURE.replace('ℹ duration_ms 32.603375', 'ℹ duration_ms nope'),
    SAMPLE_FAILURE.replace('ℹ cancelled 0', 'ℹ cancelled 1'),
    SAMPLE_FAILURE.slice(0, SAMPLE_FAILURE.indexOf('✖ failing tests:')),
    `${SAMPLE_PASS}\n${SAMPLE_PASS}`,
    SAMPLE_PASS.replace('ℹ suites 0', 'ℹ suites 1'),
    SAMPLE_PASS.replace('✔ unrelated', '▶ suite\n  ✔ unrelated'),
    SAMPLE_PASS.replace('✔ unrelated', '✔ answer is 42'),
    SAMPLE_PASS.replace('✔ unrelated (0.091166ms)', '✔  (0.091166ms)'),
    SAMPLE_PASS.replace('✔ unrelated (0.091166ms)', '✔ unrelated (0.091166ms) # SKIP'),
    SAMPLE_PASS.replace('✔ unrelated (0.091166ms)', '✔ unrelated (0.091166ms)\ncontinuation'),
    SAMPLE_PASS.replace('ℹ duration_ms 48.388292', 'ℹ duration_ms Infinity'),
  ];
  for (const output of failures) {
    const run = evidence(output, output.includes('✖') ? 1 : 0);
    assert.equal(targets(output, run, () => false, SAMPLE_DIGEST), undefined, output);
  }
});

test('rejects load and syntax failures even when the summary contains an assertion-shaped label', () => {
  const load = `✖ AssertionError [ERR_ASSERTION] (1ms)\nℹ tests 1\nℹ suites 0\nℹ pass 0\nℹ fail 1\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\nℹ duration_ms 1\n\n✖ failing tests:\n\n✖ AssertionError [ERR_ASSERTION] (1ms)\n  Error [ERR_MODULE_NOT_FOUND]: missing\n`;
  assert.equal(targets(load, evidence(load, 1), () => false, SAMPLE_DIGEST), undefined);
});

test('rejects truncated assertion diagnostics and misleading assertion text', () => {
  const truncated = SAMPLE_FAILURE.replace(
    '  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:',
    '  Error: setup failed',
  ).replace(/\n  41 !== 42[\s\S]*$/, '\n',
  );
  assert.equal(targets(truncated, evidence(truncated, 1), () => false, SAMPLE_DIGEST), undefined);

  const misleading = SAMPLE_FAILURE.replace(
    '  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:',
    "  Error: setup failed\n  AssertionError [ERR_ASSERTION]: blocked\n    code: 'ERR_ASSERTION',",
  );
  assert.equal(targets(misleading, evidence(misleading, 1), () => false, SAMPLE_DIGEST), undefined);

  const truncatedObject = SAMPLE_FAILURE.replace(/\n  }\n$/, '\n');
  assert.equal(targets(truncatedObject, evidence(truncatedObject, 1), () => false, SAMPLE_DIGEST), undefined);

  const trailingJunk = SAMPLE_FAILURE.replace('\n  }\n', '\n  }\noops\n');
  assert.equal(targets(trailingJunk, evidence(trailingJunk, 1), () => false, SAMPLE_DIGEST), undefined);
});

test('does not infer directives from labels or merge skip and todo counts', () => {
  const skippedLabel = '✔ answer # SKIP (0.1ms)\n✔ extra (0.2ms)\nℹ tests 2\nℹ suites 0\nℹ pass 2\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\nℹ duration_ms 1\n';
  assert.equal(targets(skippedLabel, evidence(skippedLabel, 0), () => false, undefined), undefined);

  const wrongDirectiveCount = SAMPLE_PASS
    .replace('✔ answer is 42 (0.387041ms)', '﹣ answer is 42 (0.387041ms) # TODO')
    .replace('ℹ pass 2', 'ℹ pass 1')
    .replace('ℹ skipped 0', 'ℹ skipped 1');
  assert.equal(targets(wrongDirectiveCount, evidence(wrongDirectiveCount, 0), () => false, undefined), undefined);
});

test('accepts a real assertion stack from a named function', () => {
  const named = SAMPLE_FAILURE.replace(
    'at TestContext.<anonymous> (',
    'at TestContext.checkAnswer (',
  );
  assert.deepEqual(targets(named, evidence(named, 1), () => false, SAMPLE_DIGEST), ['answer is 42']);
});
