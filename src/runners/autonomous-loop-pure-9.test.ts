import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { execGit, tryResolveLooseCommit } from '../core/git.js';
import { formatMissionReportText, runMission } from './mission.js';
import {
  enterAutonomousLoopGitEnv,
  fixture,
  leaveAutonomousLoopGitEnv,
  missionJobs,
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

test('runs the headless stages, feeds failures into retries, and escalates exhausted jobs', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const calls: string[] = [];
  const report = await runMission({
    repoRoot, cacheRoot, routing, maxFixRounds: 2,
    jobs: [...missionJobs, { id: 'unfixable', role: 'implement', prompt: 'Unfixable' }],
    gateVerifier: async ({ worktreePath }) => {
      calls.push('check');
      const content = await readFile(join(worktreePath, 'tracked.txt'), 'utf8');
      return content === 'broken'
        ? { passed: false, summary: 'gate failure evidence' }
        : passingMissionVerification();
    },
    executor: async ({ command, stdin, cwd }) => {
      const prompt = stdin ?? '';
      if (command === 'codex') {
        calls.push('builder');
        const change = prompt.includes('Unfixable') ? 'broken' : prompt.includes('Need proof') ? 'fixed-with-proof'
          : prompt.includes('gate failure evidence') ? 'fixed' : 'broken';
        await writeFile(join(cwd, 'tracked.txt'), change);
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      assert.equal(command, 'claude');
      assert.match(prompt, /Independently review/);
      calls.push('verifier');
      const content = await readFile(join(cwd, 'tracked.txt'), 'utf8');
      const approved = content === 'fixed-with-proof';
      return {
        exitCode: 0, stderr: '', stdout: JSON.stringify({
          verdict: approved ? 'approve' : 'reject',
          summary: approved ? 'Confirmed' : 'Need proof',
          blockingReasons: approved ? [] : ['Need proof of the fix'],
        }),
      };
    },
  });
  assert.equal(report.status, 'fail');
  assert.deepEqual(report.jobs.map(({ verdict, attempts }) => [verdict, attempts.map(({ stage }) => stage)]), [
    ['approve', ['gate', 'verifier', 'verifier']], ['escalate', ['gate', 'gate', 'gate']],
  ], JSON.stringify(report.jobs));
  assert.deepEqual(calls.slice(0, 8), ['builder', 'check', 'builder', 'check', 'verifier', 'builder', 'check', 'verifier']);
  const [accepted, exhausted] = report.jobs;
  assert.ok(accepted && exhausted);
  assert.equal(await execGit(repoRoot, ['show', `${accepted.branchName}:tracked.txt`]), 'fixed-with-proof');
  assert.equal(await tryResolveLooseCommit(repoRoot, `refs/heads/${exhausted.branchName}`), null);
  assert.match(formatMissionReportText(report), /unfixable.*escalate/);
});
