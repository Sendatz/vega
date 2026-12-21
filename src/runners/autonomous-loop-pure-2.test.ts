import assert from 'node:assert/strict';

import test, { after, before } from 'node:test';

import type { AgentRoutingConfig } from '../core/agent-router.js';

import { finalizeMissionJob, prepareMission, runMissionGate } from './mission.js';

import { enterAutonomousLoopGitEnv, fixture, leaveAutonomousLoopGitEnv, missionJobs, passingMissionVerification, routing } from './autonomous-loop.test.fixture.js';

before(() => enterAutonomousLoopGitEnv());

after(() => leaveAutonomousLoopGitEnv());

test('chooses a configured verify target when review would fall back to the builder', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const options = { repoRoot, cacheRoot, jobs: missionJobs };
  const configured: AgentRoutingConfig = {
    ...routing,
    targets: [...routing.targets, { id: 'verifier', harness: 'gemini' }],
    strategy: { kind: 'by-role', roles: { verify: 'verifier' }, fallback: 'builder' },
  };
  const plan = await prepareMission({ ...options, routing: configured });
  assert.equal(plan.jobs[0]?.builderTarget.id, 'builder');
  assert.equal(plan.jobs[0]?.verifierTarget.id, 'verifier');
  const fixed = await prepareMission({ ...options, routing: { ...routing, strategy: { kind: 'fixed', target: 'builder' } } });
  assert.equal(fixed.jobs[0]?.verifierTarget.id, 'reviewer');
});

test('requires a distinct mission verifier in strict mode and preserves explicit routing otherwise', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const explicitReview: AgentRoutingConfig = {
    ...routing, strategy: { kind: 'by-role', roles: { review: 'builder' }, fallback: 'builder' },
  };
  const [builder] = routing.targets;
  assert.ok(builder);
  const options = { repoRoot, cacheRoot, routing: explicitReview, jobs: missionJobs };
  const oneTarget = { ...explicitReview, targets: [builder] };
  const strict = { ...options, requireDistinctVerifier: true };
  await assert.rejects(prepareMission({ ...strict, routing: oneTarget }), /independent verifier distinct from the builder/);
  await assert.rejects(prepareMission({ ...strict, verifierTarget: builder }), /independent verifier distinct from the builder/);
  assert.equal((await prepareMission(strict)).jobs[0]?.verifierTarget.id, 'reviewer');
  assert.equal((await prepareMission(options)).jobs[0]?.verifierTarget.id, 'builder');
  assert.equal((await prepareMission({ ...options, routing: oneTarget })).jobs[0]?.verifierTarget.id, 'builder');
  assert.equal((await prepareMission({ ...options, routing, verifierTarget: builder })).jobs[0]?.verifierTarget.id, 'builder');
});

test('requires distinct supplied identities for mission approval', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const { runId, jobs: [job] } = await prepareMission({ repoRoot, cacheRoot, routing, jobs: missionJobs });
  assert.ok(job);
  const key = { runId, cacheRoot, jobId: job.jobId };
  await runMissionGate({ ...key, gateVerifier: async () => passingMissionVerification() });
  const approval = { ...key, verdict: 'approve', summary: 'Reviewed', ownerId: 'builder' } as const;
  const selfApproval = { ...approval, verifierId: ' builder ' };
  const independentApproval = { ...approval, verifierId: 'reviewer' };
  await assert.rejects(finalizeMissionJob(selfApproval),
    /Mission approval requires an independent verifier distinct from the builder/);
  const outcome = await finalizeMissionJob(independentApproval);
  assert.equal(outcome.verdict, 'approve');
  await assert.rejects(finalizeMissionJob(selfApproval), /independent verifier/);
});
