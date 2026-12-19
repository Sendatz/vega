import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  base, digest, hash, head, merge, produceArtifact, runCiApprovalConsumer, scenarios, testedBase, workflowPath,
} from './ci-approval-workflow.test.fixture.js';

test('only the trusted base producer runs with read-only contents and uploads its named record', () => {
  const workflow = readFileSync(new URL(`../${workflowPath}`, import.meta.url), 'utf8');
  const lines = workflow.split(/\r?\n/).filter(line => line.trim());
  assert.deepEqual(lines, [
    'name: CI executable config approval producer',
    'on:',
    '  pull_request_target:',
    '    types: [opened, synchronize, reopened]',
    'permissions:',
    '  contents: read',
    'concurrency:',
    '  group: ci-approval-${{ github.event.pull_request.number }}',
    '  cancel-in-progress: true',
    'jobs:',
    '  produce:',
    '    runs-on: ubuntu-latest',
    '    timeout-minutes: 5',
    '    steps:',
    '      - name: Check out trusted producer',
    '        uses: actions/checkout@v7',
    '        with:',
    '          ref: ${{ github.event.pull_request.base.sha }}',
    '          persist-credentials: false',
    '      - uses: actions/setup-node@v7',
    '        with:',
    '          node-version: 22',
    '          package-manager-cache: false',
    '      - name: Produce approval record',
    '        id: produce',
    '        env:',
    '          GITHUB_TOKEN: ${{ github.token }}',
    '          SVEGA_APPROVED_CONFIG_SHA256: ${{ vars.SVEGA_APPROVED_CONFIG_SHA256 }}',
    '        run: node scripts/ci-approval-producer.mjs --event-path "$GITHUB_EVENT_PATH" --out approval-record.json --github-output "$GITHUB_OUTPUT"',
    '      - name: Upload approval record',
    '        uses: actions/upload-artifact@v7',
    '        with:',
    '          name: ${{ steps.produce.outputs.artifact-name }}',
    '          path: approval-record.json',
    '          if-no-files-found: error',
    '          retention-days: 30',
  ]);
});

test('CI and release remain independent of the producer during rollout', () => {
  for (const name of ['ci', 'release']) {
    const caller = readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8');
    assert.doesNotMatch(caller, /ci-approval|SVEGA_APPROVED_CONFIG_SHA256|needs:\s*approval/);
    assert.match(caller, /run: npm run check/);
  }
});

for (const scenario of scenarios) {
  test(`producer artifact reaches the consumer for ${scenario.label}`, async t => {
    const { root, candidate, env, evidence, headRepo } = await produceArtifact(t, scenario);
    const result = join(root, 'consumer-output');
    assert.equal(evidence.decision, scenario.decision);
    assert.equal(evidence.reason, scenario.reason);
    assert.deepEqual(evidence.pullRequest, {
      number: 41,
      base: { ref: 'main', sha: base, testedSha: testedBase },
      head: { ref: 'feature', sha: head, repository: { fullName: headRepo, fork: scenario.fork ?? false } },
      mergeSha: merge,
    });

    const consumed = await runCiApprovalConsumer({
      env,
      argv: ['--once', '--pr-number', '41', '--head-sha', head, '--merge-sha', merge, '--root', candidate, '--output', result],
    });
    if (scenario.decision === 'denied') {
      assert.equal(consumed.status, 1);
      assert.ok(consumed.stderr.includes(`denied (${scenario.reason})`), consumed.stderr);
      assert.equal(existsSync(result), false);
    } else {
      assert.equal(consumed.status, 0, consumed.stderr);
      assert.equal(readFileSync(result, 'utf8'), `digest=${scenario.empty ? hash('') : digest}\ndecision=${scenario.decision}\n`);
    }
  });
}
