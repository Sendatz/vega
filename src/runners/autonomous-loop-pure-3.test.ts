import assert from 'node:assert/strict';

import { stat } from 'node:fs/promises';

import test, { after, before } from 'node:test';

import { runMission } from './mission.js';

import { enterAutonomousLoopGitEnv, fixture, leaveAutonomousLoopGitEnv, passingMissionVerification, recordingMissionExecutor, routing } from './autonomous-loop.test.fixture.js';

before(() => enterAutonomousLoopGitEnv());

after(() => leaveAutonomousLoopGitEnv());

test('rejects invalid schedules before preparing any worktree', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const jobs = [{ id: 'a', role: 'implement' as const }, { id: 'b', role: 'implement' as const }];
  const base = { repoRoot, cacheRoot, routing, jobs, executor: async () => ({ exitCode: 0, stdout: '', stderr: '' }) };
  await assert.rejects(runMission({ ...base, jobDependencies: { a: ['b'], b: ['a'] } }), /cycle/);
  await assert.rejects(runMission({ ...base, jobDependencies: { a: ['missing'] } }), /unknown task: missing/);
  await assert.rejects(runMission({ ...base, jobDependencies: { a: ['a'] } }), /depends on itself/);
  await assert.rejects(runMission({ ...base, jobFeatures: { ghost: ['x'] } }), /jobFeatures names unknown job: ghost/);
  await assert.rejects(runMission({ ...base, jobResources: { a: [' '] } }), /blank feature or resource/);
  await assert.rejects(stat(cacheRoot));
});

test('checks path map job ids before preparation once dependencies, features, or resources are declared', { timeout: 30000 }, async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const jobs = [{ id: 'a', role: 'implement' as const }, { id: 'b', role: 'implement' as const }];
  const calls: string[] = [];
  const base = {
    repoRoot, cacheRoot, routing, jobs, maxFixRounds: 0,
    gateVerifier: async () => { calls.push('gate'); return passingMissionVerification(); },
    executor: async ({ command }: { command: string }) => {
      calls.push(command);
      return { exitCode: 0, stdout: JSON.stringify({ verdict: 'approve', summary: 'Approved' }), stderr: '' };
    },
  };
  const jobPaths = { a: ['src/a.ts'], typo: ['src/b.ts'] };
  for (const mode of [{ jobDependencies: {} }, { jobFeatures: {} }, { jobResources: {} }]) {
    await assert.rejects(runMission({
      ...base, ...mode, jobPaths, resolveJobPolicy: async (): Promise<never> => { calls.push('prepare'); throw new Error('prepared'); },
    }), /jobPaths names unknown job: typo/);
  }
  assert.deepEqual(calls, []);
  await assert.rejects(stat(cacheRoot));
  const known = await runMission({ ...base, jobDependencies: { b: ['a'] }, jobPaths: { a: ['src/a.ts'], b: ['src/b.ts'] } });
  assert.deepEqual(known.jobs.map(({ jobId, attempts }) => [jobId, attempts.length]), [['a', 1], ['b', 1]]);
  const legacy = await runMission({ ...base, jobPaths });
  assert.deepEqual(legacy.jobs.map(({ jobId, attempts }) => [jobId, attempts.length]), [['a', 1], ['b', 1]]);
});

test('treats a job id naming a prototype key as having no declared paths', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const { executor } = recordingMissionExecutor(async () => undefined);
  const report = await runMission({
    repoRoot, cacheRoot, routing, jobs: [{ id: 'constructor', role: 'implement' }], jobPaths: {},
    executor, gateVerifier: async () => passingMissionVerification(),
  });
  assert.equal(report.status, 'pass', JSON.stringify(report.jobs));
});
