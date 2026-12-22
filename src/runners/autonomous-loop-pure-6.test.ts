import assert from 'node:assert/strict';

import { readFile, realpath, writeFile } from 'node:fs/promises';

import { join } from 'node:path';

import test, { after, before } from 'node:test';

import { execGit, tryResolveLooseCommit } from '../core/git.js';

import { readOutcomeTrail } from '../core/outcome-trail.js';

import { mergePolicyPacks } from '../core/policy-pack.js';

import { finalizeMissionJob, prepareMission, runMission, runMissionGate } from './mission.js';

import { enterAutonomousLoopGitEnv, fixture, leaveAutonomousLoopGitEnv, missionJobs, passingMissionVerification, routing } from './autonomous-loop.test.fixture.js';

before(() => enterAutonomousLoopGitEnv());

after(() => leaveAutonomousLoopGitEnv());

test('records the base and committed head with gate evidence in the mission outcome', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const { runId, jobs: [job] } = await prepareMission({ repoRoot, cacheRoot, routing, jobs: missionJobs });
  assert.ok(job);
  await writeFile(join(job.worktreePath, 'tracked.txt'), 'reviewed change\n');
  const key = { runId, cacheRoot, jobId: job.jobId };
  await runMissionGate({ ...key, gateVerifier: async () => passingMissionVerification('Policy checks passed') });
  const approval = { ...key, verdict: 'approve', summary: 'Reviewed' } as const;
  const outcome = await finalizeMissionJob(approval);
  const headSha = (await execGit(repoRoot, ['rev-parse', job.branchName])).trim();
  assert.notEqual(headSha, job.baseSha);
  assert.equal(outcome.baseSha, job.baseSha);
  assert.equal(outcome.headSha, headSha);
  assert.match(outcome.gateSummary, /Policy checks passed/);
  const persisted: unknown = JSON.parse(await readFile(join(cacheRoot, 'runs', runId, 'job-1', 'finalize.json'), 'utf8'));
  assert.deepEqual(persisted, outcome);
});

test('feeds structured findings and non-line gate failures into the retry round', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const builderPrompts: string[] = [];
  const policy = mergePolicyPacks([], { overlay: { tests: { unit: { command: 'unit test' } } } });
  const report = await runMission({
    repoRoot, cacheRoot, routing, policy, testMode: 'unit', jobs: missionJobs, maxFixRounds: 1,
    gateVerifier: async () => ({
      passed: false,
      summary: 'Static checks failed; model check failed without line findings',
      checks: [
        {
          tool: 'tsc', mode: 'diff-lines', status: 'fail', durationMs: 1, suppressedBaselineCount: 0, command: 'tsc',
          blocking: [{
            tool: 'tsc', ruleId: 'TS2322', file: 'src/retry.ts', line: 12, column: 5, severity: 'error',
            message: 'Type mismatch', fixHint: 'Return a number',
          }],
        },
      ],
    }),
    runTestMode: async () => ({ exitCode: 1, stdout: '', stderr: 'unit test: expected 3 retries' }),
    executor: async ({ command, stdin }) => {
      assert.equal(command, 'codex');
      builderPrompts.push(stdin ?? '');
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(report.status, 'fail');
  const retry = builderPrompts[1] ?? '';
  assert.ok(retry.includes('Fix 1 finding:\nsrc/retry.ts\n  12:5 [tsc TS2322] Type mismatch Hint: Return a number'), retry);
  assert.match(retry, /check: Static checks failed; model check failed without line findings/);
  assert.match(retry, /test: unit test: expected 3 retries/);
});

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
