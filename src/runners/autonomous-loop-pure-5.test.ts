import assert from 'node:assert/strict';

import { realpath } from 'node:fs/promises';

import { join } from 'node:path';

import test, { after, before } from 'node:test';

import { execGit } from '../core/git.js';

import { mergePolicyPacks } from '../core/policy-pack.js';

import { prepareMission, runMission, runMissionGate } from './mission.js';

import { enterAutonomousLoopGitEnv, fixture, leaveAutonomousLoopGitEnv, missionJobs, orderedJobs, passingMissionVerification, routing } from './autonomous-loop.test.fixture.js';

before(() => enterAutonomousLoopGitEnv());

after(() => leaveAutonomousLoopGitEnv());

test('rejects invalid mission parallelism before creating worktrees', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  for (const parallel of [0, -1, 1.5, Number.NaN]) {
    await assert.rejects(runMission({ repoRoot, cacheRoot, routing, jobs: orderedJobs, parallel }),
      { message: 'Mission parallelism must be a positive integer' });
  }
  await assert.rejects(realpath(cacheRoot), { code: 'ENOENT' });
  assert.equal(await execGit(repoRoot, ['branch', '--list', 'svega/mission/*']), '');
});

test('runs required Policy Pack workflows directly from a persisted native plan', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const policy = mergePolicyPacks([], { overlay: { workflows: [
    { id: 'ready', stage: 'pre-pr', command: 'check readiness', required: true, repoMatch: 'repo' },
    { id: 'wrong-repo', stage: 'pre-pr', command: 'wrong command', required: true, repoMatch: 'elsewhere' },
  ] } });
  const { runId, jobs: [job] } = await prepareMission({ repoRoot, cacheRoot, routing, jobs: missionJobs, policy, executionMode: 'harness-native' });
  assert.ok(job);
  const commands: string[] = [];
  const gate = await runMissionGate({
    runId, cacheRoot, jobId: job.jobId, trustStatus: 'trusted',
    gateVerifier: async () => passingMissionVerification(),
    executor: async ({ args }) => {
      commands.push(args.at(-1) ?? '');
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  });
  assert.deepEqual(commands, ['check readiness']);
  assert.equal(gate.status, 'pass');
});

test('prepareMission injects worker contract, discipline or pstack path, and live entry-point verifier prompt', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const skillRoot = join(cacheRoot, 'skills-svega');
  const pstackSkill = join(cacheRoot, 'poteto-mode', 'SKILL.md');
  const withPstack = await prepareMission({
    repoRoot, cacheRoot, routing, skillRoot,
    pstackState: { detected: true, enabled: true, mode: 'auto', source: 'default', skillPath: pstackSkill },
    jobs: [{ id: 'p-on', role: 'implement', prompt: 'Fix bug' }],
  });
  const [onJob] = withPstack.jobs;
  assert.ok(onJob !== undefined);
  assert.ok(onJob.builderPrompt.startsWith(`Read ${join(skillRoot, 'worker.md')} before anything else. You are the builder.`));
  assert.ok(onJob.builderPrompt.includes(`pstack is enabled. Read ${pstackSkill} and follow it for how to work.`));
  assert.ok(onJob.verifierPrompt.startsWith(`Read ${join(skillRoot, 'worker.md')} before anything else. You are the verifier.`));
  assert.ok(onJob.verifierPrompt.includes('Exercise the change through its real entry point'));
  assert.ok(onJob.verifierPrompt.includes('command, expected, observed'));

  const withoutPstack = await prepareMission({
    repoRoot, cacheRoot, routing, skillRoot,
    pstackState: { detected: false, enabled: false, mode: 'off', source: 'global' },
    jobs: [{ id: 'p-off', role: 'implement', prompt: 'Fix bug' }],
  });
  const [offJob] = withoutPstack.jobs;
  assert.ok(offJob !== undefined);
  assert.ok(offJob.builderPrompt.includes(`pstack is disabled. Read ${join(skillRoot, 'discipline.md')} and follow it for how to work.`));
});
