import assert from 'node:assert/strict';
import fsPromises, { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { finalizeMissionJob, loadPreparedMissionRun, runMissionGate } from './mission.js';

test('resolves the mission cache root once for each load and job phase', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'svega-job-root-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'cache');
  const directory = join(root, 'runs', 'run', 'job-1');
  await mkdir(directory, { recursive: true });
  const target = { id: 'agent', harness: 'codex' };
  const job = {
    jobId: 'fix', branchName: 'svega/mission/run/job-1', worktreePath: join(root, 'worktrees', 'mission', 'run', 'job-1'),
    baseSha: 'a'.repeat(40), builderPrompt: 'build', verifierPrompt: 'review',
    builderTarget: target, verifierTarget: target, gateCommands: [{ kind: 'check' }],
  };
  const run = {
    runId: 'run', repoRoot: join(base, 'repo'), createdAt: '2026-01-01T00:00:00.000Z',
    executionMode: 'headless', keepBranches: 'none', jobs: [job],
  };
  const outcome = {
    runId: 'run', jobId: 'fix', branchName: job.branchName, baseSha: job.baseSha, verdict: 'reject' as const,
    summary: 'Rejected', blockingReasons: [], gateSummary: 'check: fail', branchRetained: false,
  };
  await writeFile(join(root, 'runs', 'run.json'), JSON.stringify(run));
  await writeFile(join(root, 'runs', 'broken.json'), '{}');
  await writeFile(join(directory, 'finalization.json'), JSON.stringify({
    phase: 'complete', openDraftPr: false, timestamp: run.createdAt, outcome,
  }));
  const spy = t.mock.method(fsPromises, 'realpath');
  const resolvesRootOnce = async (use: () => Promise<void>) => {
    spy.mock.resetCalls();
    await use();
    assert.equal(spy.mock.calls.filter((call) => call.arguments[0] === root).length, 1);
  };
  const key = { cacheRoot: root, runId: 'run', jobId: 'fix' };
  try {
    syncBuiltinESMExports();
    for (let repeat = 0; repeat < 2; repeat += 1) {
      await resolvesRootOnce(async () => assert.deepEqual(await loadPreparedMissionRun(root, 'run'), run));
      await resolvesRootOnce(() => assert.rejects(loadPreparedMissionRun(root, 'absent'),
        { message: 'Mission run not found: absent' }));
      await resolvesRootOnce(() => assert.rejects(loadPreparedMissionRun(root, 'broken'),
        { message: `Invalid mission manifest: ${join(root, 'runs', 'broken.json')}` }));
      await resolvesRootOnce(() => assert.rejects(runMissionGate({ ...key, jobId: 'absent' }),
        { message: 'Mission job not found: absent' }));
      await resolvesRootOnce(() => assert.rejects(runMissionGate(key),
        { message: 'Mission job finalization already started' }));
      await resolvesRootOnce(async () => assert.deepEqual(
        await finalizeMissionJob({ ...key, verdict: 'reject', summary: 'Rejected' }), outcome));
    }
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
});
