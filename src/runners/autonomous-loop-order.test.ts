import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { runMission } from './mission.js';
import {
  enterAutonomousLoopGitEnv,
  fixture,
  leaveAutonomousLoopGitEnv,
  orderedJobs,
  passingMissionVerification,
  recordingMissionExecutor,
  routing,
} from './autonomous-loop.test.fixture.js';

before(() => enterAutonomousLoopGitEnv());
after(() => leaveAutonomousLoopGitEnv());

test('runs headless jobs one at a time by default', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const { events, executor } = recordingMissionExecutor(() => new Promise((resolve) => { setImmediate(resolve); }));
  const report = await runMission({
    repoRoot, cacheRoot, routing, jobs: orderedJobs, executor, gateVerifier: async () => passingMissionVerification(),
  });
  assert.equal(report.status, 'pass', JSON.stringify(report.jobs));
  assert.deepEqual(events, ['build first', 'review first', 'build second', 'review second', 'build third', 'review third']);
});
