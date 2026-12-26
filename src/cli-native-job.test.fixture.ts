import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { setup } from './cli-mission-schedule.test.fixture.js';
import { isolated, targets } from './cli-native-order.test.fixture.js';
import type { AgentJobSpec } from './core/agent-router.js';
import { finalizeMissionJob, prepareMission, runMissionGate, type MissionVerdict } from './runners/mission.js';

const exercised = {
  tool: 'node-test', mode: 'diff-files', status: 'pass', execution: 'success', durationMs: 0, blocking: [], suppressedBaselineCount: 0, command: 'synthetic',
} as const;

export async function native(t: TestContext, jobs: readonly AgentJobSpec[]) {
  const { git, repo: repoRoot, cache: cacheRoot } = await setup(t);
  const plan = await isolated(() => prepareMission({ ...targets, repoRoot, cacheRoot, jobs, executionMode: 'harness-native' }));
  for (const { jobId, worktreePath } of plan.jobs) writeFileSync(join(worktreePath, `${jobId}.txt`), 'synthetic\n');
  const position = (id: string) => plan.jobs.findIndex(({ jobId }) => jobId === id);
  const evidence = (id: string) => join(cacheRoot, 'runs', plan.runId, `job-${position(id) + 1}`, 'finalization.json');
  const head = (id: string) => git('rev-parse', `refs/heads/${plan.jobs[position(id)]?.branchName}`);
  const checked: string[] = [];
  const gate = (jobId: string) => isolated(() => runMissionGate({
    cacheRoot, runId: plan.runId, jobId,
    gateVerifier: async () => {
      checked.push(jobId);
      return { passed: true, checks: [exercised] };
    },
  }));
  const finish = (jobId: string, verdict: MissionVerdict = 'approve') => isolated(() => finalizeMissionJob({
    cacheRoot, runId: plan.runId, jobId, verdict, summary: 'synthetic', ownerId: 'o', verifierId: 'v',
  }));
  const assertBlocked = (attempt: Promise<unknown>, id: string, predecessor: string) =>
    assert.rejects(attempt, new RegExp(`Mission job ${id} requires an approved finalization of ${predecessor}`));
  return { cacheRoot, plan, evidence, head, checked, gate, finish, assertBlocked };
}
