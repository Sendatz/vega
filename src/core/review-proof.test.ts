import assert from 'node:assert/strict';
import test from 'node:test';
import {
  checkDiffTestDelta, createReviewProof, exportGithubRulesetConfig, verifyReviewProof,
  type ReviewProofInput,
} from './review-proof.js';

const input: ReviewProofInput = {
  commitSha: 'a'.repeat(40),
  command: 'npm run check',
  exitCode: 0,
  stdout: 'abc',
  stderr: '',
  verifierId: 'reviewer-1',
  ownerId: 'builder-1',
};
const expected = { commitSha: input.commitSha, command: input.command, ownerId: input.ownerId };

function failureOf(proof: unknown, expectation = expected): string | undefined {
  const result = verifyReviewProof(proof, expectation);
  return result.valid ? undefined : result.failure;
}

test('a proof survives a JSON round trip and carries SHA-256 output digests', () => {
  const proof = createReviewProof(input);
  assert.equal(proof.stdoutDigest, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(proof.stderrDigest, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.deepEqual(verifyReviewProof(JSON.parse(JSON.stringify(proof)), expected), { valid: true, proof });
});

test('editing any bound field or the receipt is reported as tampering', () => {
  const proof = createReviewProof(input);
  const edits = {
    commitSha: 'b'.repeat(40),
    command: 'true',
    exitCode: 1,
    stdoutDigest: '0'.repeat(64),
    stderrDigest: '0'.repeat(64),
    verifierId: 'reviewer-2',
    ownerId: 'builder-2',
    receiptDigest: '0'.repeat(64),
  };
  for (const [field, value] of Object.entries(edits)) {
    assert.equal(failureOf({ ...proof, [field]: value }), 'tampered', field);
  }
});

test('self-review is rejected even when identities differ only by case or spacing', () => {
  for (const verifierId of ['builder-1', ' Builder-1 ']) {
    assert.equal(failureOf(createReviewProof({ ...input, verifierId })), 'self-review');
  }
});

test('an intact proof must match the expected commit, command, and owner', () => {
  const proof = createReviewProof(input);
  assert.equal(failureOf(proof, { ...expected, commitSha: 'b'.repeat(40) }), 'commit-mismatch');
  assert.equal(failureOf(proof, { ...expected, command: 'npm test' }), 'command-mismatch');
  assert.equal(failureOf(proof, { ...expected, ownerId: 'reviewer-1' }), 'owner-mismatch');
});

test('a non-zero exit is rejected unless a pass is not required', () => {
  const proof = createReviewProof({ ...input, exitCode: 2 });
  assert.equal(failureOf(proof), 'command-failed');
  assert.equal(verifyReviewProof(proof, { ...expected, requirePass: false }).valid, true);
});

test('missing or mistyped proof fields are malformed', () => {
  const proof = createReviewProof(input);
  for (const candidate of [null, 'passed', {}, { ...proof, exitCode: '0' }, { ...proof, verifierId: ' ' }]) {
    assert.equal(failureOf(candidate), 'malformed');
  }
});

test('production-only changes fail the test delta check', () => {
  const result = checkDiffTestDelta({
    changedFiles: [{ path: 'src/core/a.ts', status: 'modified' }, { path: 'README.md', status: 'modified' }],
  });
  assert.equal(result.passed, false);
  assert.deepEqual(result.productionFiles, ['src/core/a.ts']);
  assert.deepEqual(result.testFiles, []);
});

test('an added or modified test satisfies the check', () => {
  for (const status of ['added', 'modified'] as const) {
    const result = checkDiffTestDelta({
      changedFiles: [{ path: 'src/a.ts', status: 'modified' }, { path: 'src/a.test.ts', status }],
    });
    assert.equal(result.passed, true);
    assert.deepEqual(result.productionFiles, ['src/a.ts']);
    assert.deepEqual(result.testFiles, ['src/a.test.ts']);
  }
});

test('deleting or only renaming a test does not satisfy the check', () => {
  for (const status of ['deleted', 'renamed'] as const) {
    const result = checkDiffTestDelta({
      changedFiles: [{ path: 'src/a.ts', status: 'modified' }, { path: 'tests/a.ts', status }],
    });
    assert.equal(result.passed, false, status);
  }
});

test('docs-only and config-only diffs pass without tests', () => {
  const result = checkDiffTestDelta({
    changedFiles: [
      { path: 'README.md', status: 'modified' },
      { path: 'docs/guide/setup.png', status: 'added' },
      { path: 'package.json', status: 'modified' },
      { path: '.github/workflows/ci.yml', status: 'modified' },
    ],
  });
  assert.equal(result.passed, true);
  assert.deepEqual(result.productionFiles, []);
});

test('custom exclusions replace the defaults', () => {
  const changedFiles = [{ path: 'generated/client.ts', status: 'modified' as const }];
  assert.equal(checkDiffTestDelta({ changedFiles }).passed, false);
  assert.equal(checkDiffTestDelta({ changedFiles, excludePatterns: ['generated/**'] }).passed, true);
  assert.equal(
    checkDiffTestDelta({ changedFiles: [{ path: 'README.md', status: 'modified' }], excludePatterns: [] }).passed,
    false,
  );
});

test('the GitHub ruleset has the expected payload', () => {
  assert.deepEqual(exportGithubRulesetConfig({ name: 'vega', branches: ['main'], requiredStatusChecks: ['check'] }), {
    name: 'vega',
    target: 'branch',
    enforcement: 'active',
    bypass_actors: [],
    conditions: { ref_name: { include: ['refs/heads/main'], exclude: [] } },
    rules: [
      { type: 'deletion' },
      { type: 'non_fast_forward' },
      { type: 'required_linear_history' },
      {
        type: 'pull_request',
        parameters: {
          required_approving_review_count: 1,
          dismiss_stale_reviews_on_push: true,
          require_code_owner_review: false,
          require_last_push_approval: true,
          required_review_thread_resolution: false,
        },
      },
      {
        type: 'required_status_checks',
        parameters: {
          strict_required_status_checks_policy: true,
          required_status_checks: [{ context: 'check' }],
        },
      },
    ],
  });
});

test('ruleset output does not depend on input order or duplicates', () => {
  const a = exportGithubRulesetConfig({
    name: 'vega', branches: ['release/*', 'main'], requiredStatusChecks: ['test', 'lint'],
  });
  const b = exportGithubRulesetConfig({
    name: 'vega', branches: ['main', 'refs/heads/main', 'release/*'], requiredStatusChecks: ['lint', 'test', 'lint'],
  });
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.deepEqual(a.conditions.ref_name.include, ['refs/heads/main', 'refs/heads/release/*']);
});

test('ruleset options relax history rules and omit an empty status check rule', () => {
  const config = exportGithubRulesetConfig({
    name: 'vega',
    branches: ['main'],
    requiredStatusChecks: [],
    requireLinearHistory: false,
    blockForcePushes: false,
    requiredApprovals: 0,
  });
  assert.deepEqual(config.rules.map((rule) => rule.type), ['deletion', 'pull_request']);
});

test('ruleset export rejects no branches and out-of-range approval counts', () => {
  const base = { name: 'vega', branches: ['main'], requiredStatusChecks: [] };
  assert.throws(() => exportGithubRulesetConfig({ ...base, branches: [' '] }));
  for (const requiredApprovals of [-1, 1.5, 11]) {
    assert.throws(() => exportGithubRulesetConfig({ ...base, requiredApprovals }));
  }
});
