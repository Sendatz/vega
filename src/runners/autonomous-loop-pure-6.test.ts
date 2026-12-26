import assert from 'node:assert/strict';

import { readFile, realpath, writeFile } from 'node:fs/promises';

import { join } from 'node:path';

import test, { after, before } from 'node:test';

import { execGit, tryResolveLooseCommit } from '../core/git.js';

import { readOutcomeTrail } from '../core/outcome-trail.js';

import { finalizeMissionJob, prepareMission, runMissionGate } from './mission.js';

import { enterAutonomousLoopGitEnv, fixture, leaveAutonomousLoopGitEnv, missionJobs, passingMissionVerification, routing } from './autonomous-loop.test.fixture.js';

before(() => enterAutonomousLoopGitEnv());

after(() => leaveAutonomousLoopGitEnv());

test('finalizes verified changes, rejects stale gate evidence, and cleans rejected branches', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const { runId, jobs: [accepted, rejected] } = await prepareMission({
    repoRoot, cacheRoot, routing, jobs: [...missionJobs, { id: 'reject', role: 'implement' }],
  });
  assert.ok(accepted && rejected);
  const approval = { runId, cacheRoot, jobId: accepted.jobId, verdict: 'approve', summary: 'Reviewed' } as const;
  await writeFile(join(accepted.worktreePath, 'new.txt'), 'verified\n');
  await assert.rejects(finalizeMissionJob(approval), /passing mission gate/);
  const verify = () => runMissionGate({ ...approval, gateVerifier: async () => passingMissionVerification() });
  await verify();
  await writeFile(join(accepted.worktreePath, 'new.txt'), 'edited after gate\n');
  await assert.rejects(finalizeMissionJob(approval), /changed since the gate/);
  await verify();
  const draftRequests: string[] = [];
  const result = await finalizeMissionJob({
    ...approval, openDraftPr: true,
    prOpener: async ({ branchName }) => { draftRequests.push(branchName); return 'https://example.test/pull/1'; },
  });
  assert.equal(result.branchRetained, true);
  assert.equal(result.prUrl, 'https://example.test/pull/1');
  assert.deepEqual(draftRequests, [accepted.branchName]);
  assert.equal(await execGit(repoRoot, ['show', `${accepted.branchName}:new.txt`]), 'edited after gate\n');
  assert.deepEqual(await finalizeMissionJob(approval), result);
  await assert.rejects(verify(), /finalization already started/);
  const gateEvidence = await readFile(join(cacheRoot, 'runs', runId, 'job-1', 'gate.json'), 'utf8');
  assert.match(gateEvidence, /"status": "pass"/);
  await assert.rejects(realpath(accepted.worktreePath), { code: 'ENOENT' });
  await writeFile(join(rejected.worktreePath, 'tracked.txt'), 'rejected change\n');
  const rejection = await finalizeMissionJob({
    ...approval, jobId: rejected.jobId, verdict: 'reject', summary: 'Blocked', blockingReasons: ['Unexpected behavior'],
    openDraftPr: true, prOpener: async () => assert.fail('Rejected job opened a pull request'),
  });
  assert.equal(rejection.branchRetained, false);
  assert.deepEqual(rejection.blockingReasons, ['Unexpected behavior']);
  assert.equal(await tryResolveLooseCommit(repoRoot, `refs/heads/${rejected.branchName}`), null);
  await assert.rejects(realpath(rejected.worktreePath), { code: 'ENOENT' });
  assert.deepEqual((await readOutcomeTrail(join(cacheRoot, 'runs', runId, 'outcomes'))).map(({ jobId, status }) => [jobId, status]), [
    [accepted.jobId, 'succeeded'], [rejected.jobId, 'failed'],
  ]);
});
