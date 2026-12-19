import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { digest, hash, head, merge, produceArtifact, scenarios } from './ci-approval-workflow.test.fixture.js';

const project = fileURLToPath(new URL('..', import.meta.url));
const workflow = (name: string) => readFileSync(join(project, '.github/workflows', name + '.yml'), 'utf8');
const { homepage }: { homepage: string } = JSON.parse(readFileSync(join(project, 'package.json'), 'utf8'));
const repository = new URL(homepage).pathname.slice(1);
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
  const lines = workflow('ci-approval-required').split(/\r?\n/).filter(line => line.trim());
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
    ...guard.map(line => '          ' + line),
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
    ...consume.map(line => '          ' + line),
    '      - name: Verify the pushed revision',
    '        id: push',
    "        if: github.event_name == 'push'",
    '        env:',
    '          SVEGA_APPROVED_CONFIG_SHA256: ${{ vars.SVEGA_APPROVED_CONFIG_SHA256 }}',
    '        run: ' + gate,
  ]);
});

test('CI and release are byte-identical to the producer rollout', () => {
  assert.equal(hash(workflow('ci')), '9af9cf89db5955b6707906d21caeeb6bb562d0e0361a6b47acd274bab36ace3d');
  assert.equal(hash(workflow('release')), 'fe06ad2a101a3aa46a167aa11c7039d134bb0e9cac950beeee62432b03872019');
});

test('missing identity, the wrong workflow and unsupported events fail before checkout', () => {
  const env = { WORKFLOW_REPOSITORY: repository, WORKFLOW_FILE: file, WORKFLOW_SHA: 'a'.repeat(40), GITHUB_EVENT_NAME: 'push' };
  const validate = (overrides: NodeJS.ProcessEnv) =>
    spawnSync('bash', ['-e', '-c', guard.join('\n')], { env: { ...env, ...overrides } }).status;
  assert.equal(validate({}), 0);
  assert.equal(validate({ GITHUB_EVENT_NAME: 'pull_request' }), 0);
  for (const invalid of [
    { WORKFLOW_REPOSITORY: 'other/project' }, { WORKFLOW_FILE: '.github/workflows/ci.yml' },
    { WORKFLOW_SHA: '' }, { WORKFLOW_SHA: 'main' }, { GITHUB_EVENT_NAME: 'pull_request_target' },
  ]) assert.equal(validate(invalid), 1);
});

const execute = promisify(execFile);
for (const scenario of scenarios) {
  test(`workflow outputs for ${scenario.label}`, async t => {
    const { root, env } = await produceArtifact(t, scenario);
    symlinkSync(project, join(root, 'enforcement'), 'dir');
    const output = join(root, 'pr-output');
    const runner = { PATH: dirname(process.execPath), GITHUB_OUTPUT: output };
    const pr = execute('/bin/bash', ['-e', '-c', consume.join(' ')], {
      cwd: root,
      timeout: 5000,
      env: {
        ...runner,
        GITHUB_API_URL: env.GITHUB_API_URL,
        GITHUB_REPOSITORY: env.GITHUB_REPOSITORY,
        GH_TOKEN: env.GITHUB_TOKEN,
        GITHUB_SHA: merge,
        PR_NUMBER: '41',
        HEAD_SHA: head,
      },
    });
    const expectedDigest = scenario.empty ? hash('') : digest;
    const expected = `digest=${expectedDigest}\ndecision=${scenario.decision}\n`;
    if (scenario.decision === 'denied') {
      await assert.rejects(pr, { code: 1, stderr: new RegExp(scenario.reason) });
      assert.equal(existsSync(output), false);
    } else {
      await pr;
      assert.equal(readFileSync(output, 'utf8'), expected);
    }

    if (scenario.fork || scenario.secondParent) return;
    const reviewed: { configHash: string } = JSON.parse(execFileSync(process.execPath, [
      'enforcement/scripts/ci-config-digest.mjs', '--root', 'candidate',
    ], { cwd: root, env: runner, encoding: 'utf8' }));
    assert.equal(reviewed.configHash, expectedDigest);
    const pushOutput = join(root, 'push-output');
    const push = spawnSync('/bin/bash', ['-e', '-c', gate], {
      cwd: root,
      encoding: 'utf8',
      env: { ...runner, GITHUB_OUTPUT: pushOutput, SVEGA_APPROVED_CONFIG_SHA256: scenario.approval ?? '' },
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
