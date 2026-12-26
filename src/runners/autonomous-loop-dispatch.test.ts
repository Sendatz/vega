import assert from 'node:assert/strict';

import test, { after, before } from 'node:test';

import { execGit } from '../core/git.js';

import { dispatchAgentJobs } from './agent-dispatch.js';

import { enterAutonomousLoopGitEnv, fixture, leaveAutonomousLoopGitEnv, routing } from './autonomous-loop.test.fixture.js';

before(() => enterAutonomousLoopGitEnv());

after(() => leaveAutonomousLoopGitEnv());

test('cleans up a wide parallel dispatch after its gates finish together', { timeout: 5000 }, async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const jobs = Array.from({ length: 12 }, (_, index) => ({ id: `parallel-${index}`, role: 'implement' }));
  const requestedJobIds = jobs.map(({ id }) => id);
  const gateJobIds: string[] = [];
  let release: (() => void) | undefined;
  const allGates = new Promise<void>((resolve) => { release = resolve; });
  const report = await dispatchAgentJobs({
    repoRoot, cacheRoot, routing, jobs, parallel: true,
    executor: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    gateVerifier: async ({ jobId }) => {
      gateJobIds.push(jobId);
      if (gateJobIds.length === jobs.length) release?.();
      await allGates;
      return { passed: true };
    },
  });
  assert.equal(report.status, 'pass', JSON.stringify(report.jobs.filter(({ status }) => status !== 'pass')));
  assert.equal(gateJobIds.length, jobs.length);
  assert.equal(new Set(gateJobIds).size, jobs.length);
  assert.deepEqual([...gateJobIds].sort(), [...requestedJobIds].sort());
  const dispatchOutcomes = report.jobs.map(({ jobId, status }) => ({ jobId, status })).sort((left, right) => left.jobId.localeCompare(right.jobId));
  assert.equal(new Set(report.jobs.map(({ jobId }) => jobId)).size, jobs.length);
  assert.deepEqual(dispatchOutcomes, [...requestedJobIds].map((jobId) => ({ jobId, status: 'pass' }))
    .sort((left, right) => left.jobId.localeCompare(right.jobId)));
  assert.equal(await execGit(repoRoot, ['branch', '--list', 'svega/dispatch/*']), '');
});
