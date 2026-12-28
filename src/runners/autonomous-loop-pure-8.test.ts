import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test, { after, before } from 'node:test';
import { hermeticGitEnv } from '../cli-test-runner.test.fixture.js';
import { execGit, tryExecGitSyncInProcess } from '../core/git.js';
import { dispatchAgentJobs } from './agent-dispatch.js';
import { finalizeMissionJob, prepareMission, runMissionGate } from './mission.js';
import {
  enterAutonomousLoopGitEnv,
  fixture,
  leaveAutonomousLoopGitEnv,
  missionJobs,
  passingMissionVerification,
  routing,
} from './autonomous-loop.test.fixture.js';

before(() => enterAutonomousLoopGitEnv());
after(() => leaveAutonomousLoopGitEnv());

test('refuses to create cache files inside a linked checkout of the target repository', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const linkedCheckout = join(cacheRoot, 'checkout');
  await execGit(repoRoot, ['worktree', 'add', '-b', 'linked', linkedCheckout, 'HEAD']);
  const options = { repoRoot, cacheRoot: join(linkedCheckout, 'cache'), routing, jobs: missionJobs };
  const outcomes = await Promise.allSettled([prepareMission(options), dispatchAgentJobs({
    ...options, executor: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
  })]);
  assert.deepEqual(outcomes.map(({ status }) => status), ['rejected', 'rejected']);
  assert.equal(await execGit(linkedCheckout, ['status', '--porcelain']), '');
  await assert.rejects(realpath(options.cacheRoot), { code: 'ENOENT' });
});

test('mission prepare attaches to an external orchestrator worktree without creating or removing it', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const root = dirname(repoRoot);
  const externalWorktree = join(root, 'orca-worktree');
  await execGit(repoRoot, ['worktree', 'add', '-b', 'feat/external-worker', externalWorktree, 'HEAD']);
  t.after(async () => {
    await execGit(repoRoot, ['worktree', 'remove', '--force', '--', externalWorktree]).catch(() => undefined);
    await execGit(repoRoot, ['branch', '-D', '--', 'feat/external-worker']).catch(() => undefined);
  });

  const prepared = await prepareMission({
    repoRoot, cacheRoot, routing, executionMode: 'orchestrator-native', keepBranches: 'none',
    jobs: [{ id: 'ext-1', role: 'implement', prompt: 'Add feature', worktree: externalWorktree }],
  });
  const [job] = prepared.jobs;
  assert.ok(job);
  assert.equal(job.worktreeOwnership, 'external');
  assert.equal(job.branchName, 'feat/external-worker');
  assert.equal(job.worktreePath, await realpath(externalWorktree));
  await assert.rejects(readdir(join(cacheRoot, 'worktrees', 'mission', prepared.runId)), { code: 'ENOENT' });

  await writeFile(join(externalWorktree, 'feature.txt'), 'implemented\n');
  const gate = await runMissionGate({
    runId: prepared.runId, jobId: job.jobId, cacheRoot,
    gateVerifier: async () => passingMissionVerification('clean'),
  });
  assert.equal(gate.status, 'pass');

  const outcome = await finalizeMissionJob({
    runId: prepared.runId, jobId: job.jobId, cacheRoot,
    ownerId: 'opencode', verifierId: 'claude', verdict: 'approve', summary: 'Verified externally',
  });
  assert.equal(outcome.branchRetained, true);
  assert.equal(outcome.branchName, 'feat/external-worker');
  assert.ok(outcome.commitSha);
  assert.equal(await readFile(join(externalWorktree, 'feature.txt'), 'utf8'), 'implemented\n');
  assert.match(await execGit(repoRoot, ['branch', '--list', 'feat/external-worker']), /feat\/external-worker/);

  const rejectedRun = await prepareMission({
    repoRoot, cacheRoot, routing, executionMode: 'orchestrator-native', keepBranches: 'none',
    jobs: [{ id: 'ext-2', role: 'implement', prompt: 'Reject check', worktree: externalWorktree }],
  });
  const rejected = await finalizeMissionJob({
    runId: rejectedRun.runId, jobId: 'ext-2', cacheRoot,
    verdict: 'reject', summary: 'Needs rework',
  });
  assert.equal(rejected.branchRetained, true);
  assert.equal(await readFile(join(externalWorktree, 'feature.txt'), 'utf8'), 'implemented\n');

  await assert.rejects(prepareMission({
    repoRoot, cacheRoot, routing, executionMode: 'headless',
    jobs: [{ id: 'bad-headless', role: 'implement', worktree: externalWorktree }],
  }), /headless/i);

  const otherRepo = join(root, 'other-repo');
  await mkdir(otherRepo);
  assert.equal(tryExecGitSyncInProcess(otherRepo, ['init', '-q', '-b', 'main'], {
    PATH: process.env.PATH ?? process.env.Path, ...hermeticGitEnv,
  }), '');
  await writeFile(join(otherRepo, 'a.txt'), 'a\n');
  await execGit(otherRepo, ['add', '.']);
  await execGit(otherRepo, ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-q', '-m', 'init']);
  await assert.rejects(prepareMission({
    repoRoot, cacheRoot, routing, executionMode: 'orchestrator-native',
    jobs: [{ id: 'wrong-repo', role: 'implement', worktree: otherRepo }],
  }), /different repository/i);
});
