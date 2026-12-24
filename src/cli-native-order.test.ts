import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { job, posixOnly, setup } from './cli-mission-schedule.test.fixture.js';
import { hermeticGitEnv } from './cli-test-runner.test.fixture.js';
import type { AgentJobSpec } from './core/agent-router.js';
import { withAmbientEnv } from './core/signing-env.js';
import {
  finalizeMissionJob, prepareMission, runMissionGate, type MissionExecutionMode, type MissionVerdict,
} from './runners/mission.js';

const target = { id: 'cheap', harness: 'claude' } as const;
const targets = {
  builderTarget: target, verifierTarget: target,
  routing: { version: 1, targets: [target], strategy: { kind: 'fixed', target: 'cheap' } },
} as const;
const exercised = {
  tool: 'node-test', mode: 'diff-files', status: 'pass', execution: 'success', durationMs: 0, blocking: [], suppressedBaselineCount: 0, command: 'synthetic',
} as const;
const isolated = <T>(use: () => Promise<T>) => withAmbientEnv({ PATH: process.env.PATH, ...hermeticGitEnv }, use);
const dependent = (id: string, ...dependsOn: string[]): AgentJobSpec => ({ ...job(id, id), dependsOn });

async function native(t: TestContext, jobs: readonly AgentJobSpec[]) {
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

test('a native job needs usable approval evidence from every direct predecessor', posixOnly, async (t) => {
  const { plan, evidence, head, checked, gate, finish, assertBlocked } = await native(t,
    [dependent('c', 'a', 'b'), job('a', 'a'), dependent('b', 'a')]);
  assert.deepEqual(plan.jobs.map(({ dependsOn }) => dependsOn), [['a', 'b'], undefined, ['a']]);
  await assertBlocked(gate('b'), 'b', 'a');
  assert.deepEqual(checked, []);
  await gate('a');
  await finish('a');
  await assertBlocked(gate('c'), 'c', 'b');
  assert.equal((await gate('b')).status, 'pass');
  const path = evidence('a');
  const healthy = readFileSync(path, 'utf8');
  const state = JSON.parse(healthy);
  const outcome = (change: object) => JSON.stringify({ ...state, outcome: { ...state.outcome, ...change } });
  for (const content of [
    '{', JSON.stringify({ ...state, phase: 'pr-handled' }),
    outcome({ runId: 'other-run' }), outcome({ jobId: 'b' }), outcome({ branchName: 'other' }), outcome({ baseSha: '0'.repeat(40) }),
    outcome({ commitSha: undefined, headSha: undefined }), outcome({ headSha: '0'.repeat(40) }), outcome({ verdict: 'escalate' }),
  ]) {
    writeFileSync(path, content);
    await assertBlocked(finish('b'), 'b', 'a');
  }
  rmSync(path);
  await assertBlocked(finish('b'), 'b', 'a');
  assert.equal(head('b'), plan.jobs[2]?.baseSha);
  writeFileSync(path, healthy);
  const approved = await finish('b');
  assert.equal(approved.verdict, 'approve');
  rmSync(path);
  assert.deepEqual(await finish('b'), approved);
});

test('a native job stays blocked behind rejected work and can still be cleaned up', posixOnly, async (t) => {
  const { cacheRoot, plan, checked, gate, finish, assertBlocked } = await native(t, [job('a', 'a'), dependent('b', 'a')]);
  await finish('a', 'reject');
  await assertBlocked(gate('b'), 'b', 'a');
  await finish('b', 'escalate');
  assert.deepEqual(checked, []);
  assert.deepEqual(plan.jobs.map(({ worktreePath }) => existsSync(worktreePath)), [false, false]);
  writeFileSync(join(cacheRoot, 'runs', `${plan.runId}.json`), JSON.stringify({
    ...plan, jobs: plan.jobs.map((item) => ({ ...item, dependsOn: 'a' })),
  }));
  await assert.rejects(gate('b'), /Invalid mission manifest/);
});

test('only native preparation validates and records the job graph', posixOnly, async (t) => {
  const { repo: repoRoot, cache: cacheRoot } = await setup(t);
  const prepare = (executionMode: MissionExecutionMode, jobs: readonly AgentJobSpec[]) =>
    isolated(() => prepareMission({ ...targets, repoRoot, cacheRoot, jobs, executionMode }));
  await assert.rejects(prepare('harness-native', [dependent('a', 'ghost')]), /unknown task: ghost/);
  await assert.rejects(prepare('harness-native', [dependent('a', 'b'), dependent('b', 'a')]), /dependency cycle/);
  await assert.rejects(prepare('harness-native', [job('a', 'a'), job('a', 'a')]), /duplicate mission job ID/);
  assert.equal(existsSync(join(cacheRoot, 'worktrees')), false);
  assert.equal(existsSync(join(cacheRoot, 'runs')), false);
  const headless = await prepare('headless', [dependent('a', 'ghost')]);
  assert.equal(headless.jobs.some((item) => 'dependsOn' in item), false);
});
