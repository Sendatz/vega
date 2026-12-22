import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { digest, hash, head, merge, produceArtifact, scenarios, workflowRepository as repository } from './ci-approval-workflow.test.fixture.js';

const project = fileURLToPath(new URL('..', import.meta.url));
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
