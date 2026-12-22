import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  assertApprovalFirst, digest, hash, head, job, merge, produceArtifact,
  runCiApprovalConsumer, runCiApprovalGate, runCiConfigDigest, scenarios, workflow,
  workflowRepository as repository,
} from './ci-approval-workflow.test.fixture.js';

const file = '.github/workflows/ci-approval-required.yml';
const guard = [
  `[[ "$WORKFLOW_REPOSITORY" == "${repository}" ]] || exit 1`,
  `[[ "$WORKFLOW_FILE" == "${file}" ]] || exit 1`,
  '[[ "$WORKFLOW_SHA" =~ ^[0-9a-f]{40}$ ]] || exit 1',
  '[[ "$GITHUB_EVENT_NAME" == pull_request || "$GITHUB_EVENT_NAME" == push ]] || exit 1',
];
const consume = [
  'node enforcement/scripts/ci-approval-consumer.mjs',
  '--pr-number "$PR_NUMBER" --head-sha "$HEAD_SHA" --merge-sha "$GITHUB_SHA"',
  '--timeout-ms 600000 --interval-ms 5000',
  '--root candidate --output "$GITHUB_OUTPUT"',
];
const gate = 'node enforcement/scripts/ci-approval-gate.mjs --root candidate --output "$GITHUB_OUTPUT"';

test('only the pinned workflow can verify the event revision with read-only permissions', () => {
  const lines = workflow('ci-approval-required').split(/\r?\n/).filter((line) => line.trim());
  assert.deepEqual(lines, [
    'name: CI executable config approval requirement',
    'on:',
    '  workflow_call:',
    '    outputs:',
    '      digest:',
    '        description: Verified executable configuration SHA-256',
    '        value: ${{ jobs.verify.outputs.digest }}',
    '      decision:',
    '        description: approved or not-required',
    '        value: ${{ jobs.verify.outputs.decision }}',
    'permissions:',
    '  actions: read',
    '  contents: read',
    'jobs:',
    '  verify:',
    '    runs-on: ubuntu-latest',
    '    timeout-minutes: 15',
    '    outputs:',
    '      digest: ${{ steps.pr.outputs.digest || steps.push.outputs.digest }}',
    '      decision: ${{ steps.pr.outputs.decision || steps.push.outputs.decision }}',
    '    steps:',
    '      - name: Validate workflow identity and event',
    '        shell: bash',
    '        env:',
    '          WORKFLOW_REPOSITORY: ${{ job.workflow_repository }}',
    '          WORKFLOW_FILE: ${{ job.workflow_file_path }}',
    '          WORKFLOW_SHA: ${{ job.workflow_sha }}',
    '        run: |',
    ...guard.map((line) => '          ' + line),
    '      - name: Check out trusted enforcement',
    '        uses: actions/checkout@v7',
    '        with:',
    '          repository: ${{ job.workflow_repository }}',
    '          ref: ${{ job.workflow_sha }}',
    '          path: enforcement',
    '          persist-credentials: false',
    '      - uses: actions/setup-node@v7',
    '        with:',
    '          node-version: 22',
    '          package-manager-cache: false',
    '      - name: Check out the tested revision as data',
    '        uses: actions/checkout@v7',
    '        with:',
    '          ref: ${{ github.sha }}',
    '          path: candidate',
    '          persist-credentials: false',
    '      - name: Verify the pull request merge',
    '        id: pr',
    "        if: github.event_name == 'pull_request'",
    '        env:',
    '          PR_NUMBER: ${{ github.event.pull_request.number }}',
    '          HEAD_SHA: ${{ github.event.pull_request.head.sha }}',
    '          GH_TOKEN: ${{ github.token }}',
    '        run: >-',
    ...consume.map((line) => '          ' + line),
    '      - name: Verify the pushed revision',
    '        id: push',
    "        if: github.event_name == 'push'",
    '        env:',
    '          SVEGA_APPROVED_CONFIG_SHA256: ${{ vars.SVEGA_APPROVED_CONFIG_SHA256 }}',
    '        run: ' + gate,
  ]);
});

test('callers pin approval and fail before checkout', () => {
  for (const caller of ['ci', 'release']) {
    assert.equal(job(caller, 'approval'), [
      'approval:',
      `    uses: ${repository}/${file}@5ac9b7945df889551aa21c1dc5b024c485b1734b`,
      '    permissions:',
      '      actions: read',
      '      contents: read',
    ].join('\n'));
    for (const name of caller === 'ci' ? ['check', 'formal-models'] : ['build']) assertApprovalFirst(caller, name);
  }
});

for (const scenario of scenarios.slice(1)) {
  test(`workflow outputs for ${scenario.label}`, async (t) => {
    const { root, candidate, env, fetchImpl } = await produceArtifact(t, scenario, { inMemoryFetch: true });
    const output = join(root, 'pr-output');
    const pr = await runCiApprovalConsumer({
      argv: [
        '--pr-number', '41',
        '--head-sha', head,
        '--merge-sha', merge,
        '--timeout-ms', '600000',
        '--interval-ms', '5000',
        '--root', candidate,
        '--output', output,
      ],
      env: {
        GITHUB_OUTPUT: output,
        GITHUB_API_URL: env.GITHUB_API_URL,
        GITHUB_REPOSITORY: env.GITHUB_REPOSITORY,
        GH_TOKEN: env.GITHUB_TOKEN,
        GITHUB_SHA: merge,
        PR_NUMBER: '41',
        HEAD_SHA: head,
      },
      ...(fetchImpl === undefined ? {} : { fetchImpl }),
    });
    const expectedDigest = scenario.empty ? hash('') : digest;
    const expected = `digest=${expectedDigest}\ndecision=${scenario.decision}\n`;
    if (scenario.decision === 'denied') {
      assert.equal(pr.status, 1);
      assert.match(pr.stderr, new RegExp(scenario.reason));
      assert.equal(existsSync(output), false);
    } else {
      assert.equal(pr.status, 0, pr.stderr);
      assert.equal(readFileSync(output, 'utf8'), expected);
    }

    if (scenario.fork || scenario.secondParent) return;
    const digestRes = runCiConfigDigest({ argv: ['--root', candidate] });
    assert.equal(digestRes.status, 0, digestRes.stderr);
    const reviewed: unknown = JSON.parse(digestRes.stdout);
    assert.ok(typeof reviewed === 'object' && reviewed !== null && 'configHash' in reviewed);
    assert.equal((reviewed as { readonly configHash: unknown }).configHash, expectedDigest);
    const pushOutput = join(root, 'push-output');
    const push = runCiApprovalGate({
      argv: ['--root', candidate, '--output', pushOutput],
      env: { GITHUB_OUTPUT: pushOutput, SVEGA_APPROVED_CONFIG_SHA256: scenario.approval ?? '' },
    });
    if (scenario.decision === 'denied') {
      assert.equal(push.status, 1);
      assert.match(push.stderr, scenario.approval ? /does not match independently approved digest/ : /requires independent approval/);
      assert.equal(existsSync(pushOutput), false);
    } else {
      assert.equal(push.status, 0, push.stderr);
      assert.equal(readFileSync(pushOutput, 'utf8'), expected);
    }
  });
}
