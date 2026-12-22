import assert from 'node:assert/strict';
import test from 'node:test';
import { assertApprovalFirst, job, workflow, workflowRepository as repository } from './ci-approval-workflow.test.fixture.js';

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
