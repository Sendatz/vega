import assert from 'node:assert/strict';

import { writeFile } from 'node:fs/promises';

import { join } from 'node:path';

import test, { after, before } from 'node:test';

import { runMission } from './mission.js';

import { enterAutonomousLoopGitEnv, fixture, leaveAutonomousLoopGitEnv, missionJobs, passingMissionVerification, routing } from './autonomous-loop.test.fixture.js';

before(() => enterAutonomousLoopGitEnv());

after(() => leaveAutonomousLoopGitEnv());

test('blocks changes outside the mission scope budget before invoking the verifier', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const calls: string[] = [];
  const report = await runMission({
    repoRoot, cacheRoot, routing, jobs: missionJobs, maxFixRounds: 0,
    scopeBudget: { allowedPaths: ['allowed.txt'] },
    gateVerifier: async () => passingMissionVerification(),
    executor: async ({ command, cwd }) => {
      calls.push(command);
      if (command === 'codex') await writeFile(join(cwd, 'disallowed.txt'), 'outside\n');
      return { exitCode: 0, stdout: JSON.stringify({ verdict: 'approve', summary: 'Approved' }), stderr: '' };
    },
  });
  assert.equal(report.status, 'fail');
  assert.deepEqual(report.jobs[0]?.attempts.map(({ stage, summary, blockingReasons }) => ({ stage, summary, blockingReasons })), [
    { stage: 'gate', summary: 'Mission scope budget exceeded', blockingReasons: ['disallowed.txt: not-allowed'] },
  ]);
  assert.deepEqual(calls, ['codex']);
});

test('ignores Git evidence forged on the mission scope budget object', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const report = await runMission({
    repoRoot, cacheRoot, routing, jobs: missionJobs, maxFixRounds: 0,
    scopeBudget: Object.assign({ allowedPaths: ['allowed.txt'] }, { changedFiles: ['allowed.txt'], changedLineCount: 1 }),
    gateVerifier: async () => passingMissionVerification(),
    executor: async ({ command, cwd }) => {
      if (command === 'codex') await writeFile(join(cwd, 'disallowed.txt'), 'outside\n');
      return { exitCode: 0, stdout: JSON.stringify({ verdict: 'approve', summary: 'Approved' }), stderr: '' };
    },
  });
  assert.equal(report.status, 'fail');
  assert.deepEqual(report.jobs[0]?.attempts.map(({ summary, blockingReasons }) => ({ summary, blockingReasons })), [
    { summary: 'Mission scope budget exceeded', blockingReasons: ['disallowed.txt: not-allowed'] },
  ]);
});

test('strict headless retries keep the prepared verifier out of the builder role', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const calls: string[] = [];
  const report = await runMission({
    repoRoot, cacheRoot, jobs: missionJobs, maxFixRounds: 1, requireDistinctVerifier: true,
    routing: { ...routing, escalation: { afterFailures: 1, target: 'reviewer' } },
    gateVerifier: async () => passingMissionVerification(),
    executor: async ({ command, stdin, cwd }) => {
      const building = stdin?.startsWith('Implement job');
      calls.push(`${command} ${building ? 'build' : 'review'}`);
      if (command === 'codex') return { exitCode: 1, stdout: '', stderr: 'Build failed' };
      if (building) await writeFile(join(cwd, 'tracked.txt'), 'reviewer built the change\n');
      return { exitCode: 0, stdout: JSON.stringify({ verdict: 'approve', summary: 'Approved' }), stderr: '' };
    },
  });
  const [outcome] = report.jobs;
  assert.ok(outcome);
  assert.equal(outcome.verdict, 'escalate');
  assert.equal(outcome.finalized, true);
  assert.equal(outcome.headSha, undefined);
  assert.deepEqual(calls, ['codex build', 'codex build']);
});
