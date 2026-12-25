import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { withAmbientEnv } from '../core/signing-env.js';
import { fixture, passingMissionVerification, recordingMissionExecutor, routing } from './autonomous-loop.test.fixture.js';
import { isolatedGitEnv } from './mission-test-proof.test.fixture.js';
import { runMission } from './mission.js';

test('treats a job id naming a prototype key as having no declared paths', (t) => withAmbientEnv(isolatedGitEnv, async () => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const runWith = async (paths: Readonly<Record<string, readonly string[]>>) => {
    const { events, executor } = recordingMissionExecutor(async () => undefined);
    const report = await runMission({
      repoRoot, cacheRoot, routing, jobs: [{ id: 'constructor', role: 'implement' }], maxFixRounds: 0,
      jobPaths: paths, scopeBudget: { jobAllowedPaths: paths },
      gateVerifier: async () => passingMissionVerification(),
      executor: async (request) => {
        if (request.command === 'codex') await writeFile(join(request.cwd, 'change.txt'), 'change\n');
        return executor(request);
      },
    });
    const attempts = report.jobs.flatMap((job) => job.attempts.map(({ stage, summary, blockingReasons, gate }) =>
      ({ stage, summary, blockingReasons, changedFiles: gate?.diff.changedFiles })));
    return { status: report.status, attempts, events };
  };

  assert.deepEqual(await runWith({}), {
    status: 'pass',
    attempts: [{ stage: 'verifier', summary: 'constructor', blockingReasons: [], changedFiles: ['change.txt'] }],
    events: ['build constructor', 'review constructor'],
  });
  assert.deepEqual(await runWith({ constructor: ['docs/'] }), {
    status: 'fail',
    attempts: [{
      stage: 'gate', summary: 'Mission scope budget exceeded',
      blockingReasons: ['change.txt: not-allowed'], changedFiles: ['change.txt'],
    }],
    events: ['build constructor'],
  });
}));
