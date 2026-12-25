import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { job, posixOnly, setup } from './cli-mission-schedule.test.fixture.js';
import { dependent, isolated, targets } from './cli-native-order.test.fixture.js';
import type { AgentJobSpec } from './core/agent-router.js';
import {
  loadPreparedMissionRun, prepareMission, type MissionExecutionMode, type PreparedMissionRun,
} from './runners/mission.js';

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

  const plan = await prepare('harness-native', [dependent('c', 'b', 'a'), dependent('b', 'a'), job('a', 'a')]);
  const persisted = await loadPreparedMissionRun(cacheRoot, plan.runId);
  const graph = ({ jobs }: PreparedMissionRun) => jobs.map(({ jobId, dependsOn }) => [jobId, dependsOn]);
  const expected = [['c', ['b', 'a']], ['b', ['a']], ['a', undefined]];
  assert.deepEqual(graph(plan), expected);
  assert.deepEqual(graph(persisted), expected);
});
