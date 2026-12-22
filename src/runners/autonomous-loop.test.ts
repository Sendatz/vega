import assert from 'node:assert/strict';

import { spawnSync } from 'node:child_process';

import { chmod, mkdir, realpath, stat, utimes, writeFile } from 'node:fs/promises';

import { delimiter, join } from 'node:path';

import test, { after, before } from 'node:test';

import { execGit } from '../core/git.js';

import { readOutcomeTrail } from '../core/outcome-trail.js';

import { dispatchAgentJobs } from './agent-dispatch.js';

import { finalizeMissionJob, prepareMission, runMission, runMissionGate } from './mission.js';

import { enterAutonomousLoopGitEnv, fixture, leaveAutonomousLoopGitEnv, missionJobs, orderedJobs, passingMissionVerification, recordingMissionExecutor, routing, scheduledExecutor } from './autonomous-loop.test.fixture.js';

before(() => enterAutonomousLoopGitEnv());

after(() => leaveAutonomousLoopGitEnv());

test('runs disjoint mission jobs in one wave and holds overlapping jobs for the next', { timeout: 20000 }, async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const ids = ['job-1', 'job-2', 'job-3'];
  const events: string[] = [];
  const jobByWorktree = new Map<string, string>();
  let release: (() => void) | undefined;
  const bothStarted = new Promise<void>((resolve) => { release = resolve; });
  let releaseFirstReview: (() => void) | undefined;
  const firstReviewed = new Promise<void>((resolve) => { releaseFirstReview = resolve; });
  const report = await runMission({
    repoRoot, cacheRoot, routing, parallel: 2, maxFixRounds: 0,
    jobs: ids.map((id) => ({ id, role: 'implement', prompt: `Change for ${id}.` })),
    jobPaths: { 'job-1': ['src/a.ts'], 'job-2': ['src/b.ts'], 'job-3': ['src/a.ts'] },
    gateVerifier: async () => passingMissionVerification(),
    executor: async ({ command, stdin, cwd }) => {
      if (command === 'codex') {
        const id = ids.find((candidate) => stdin?.includes(`Change for ${candidate}.`));
        assert.ok(id);
        jobByWorktree.set(cwd, id);
        events.push(`start ${id}`);
        if (id !== 'job-3') {
          if (jobByWorktree.size === 2) release?.();
          await bothStarted;
        }
        await writeFile(join(cwd, 'tracked.txt'), `${id}\n`);
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      const id = jobByWorktree.get(cwd);
      if (id === 'job-2') await firstReviewed;
      events.push(`reviewed ${id}`);
      if (id === 'job-1') releaseFirstReview?.();
      return { exitCode: 0, stdout: JSON.stringify({ verdict: 'approve', summary: 'Approved' }), stderr: '' };
    },
  });
  assert.equal(report.status, 'pass', JSON.stringify(report.jobs));
  assert.deepEqual(events.slice(0, 2).sort(), ['start job-1', 'start job-2']);
  assert.deepEqual(events.slice(2), ['reviewed job-1', 'reviewed job-2', 'start job-3', 'reviewed job-3']);
  assert.deepEqual(report.jobs.map(({ jobId }) => jobId), ids);
});

test('schedules dependent jobs in order and serializes shared features and resources within the parallel bound', { timeout: 30000 }, async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
  const log: string[] = [];
  const active = new Set<string>();
  const peak = { value: 0 };
  const report = await runMission({
    repoRoot, cacheRoot, routing, parallel: 2, maxFixRounds: 0,
    jobs: ids.map((id) => ({ id, role: 'implement', prompt: `Change for ${id}.` })),
    jobPaths: Object.fromEntries(ids.map((id) => [id, [`src/${id}.ts`]])),
    jobDependencies: { b: ['a'] },
    jobFeatures: { c: ['auth'], d: ['auth'] },
    jobResources: { e: ['port:3000'], f: ['port:3000'] },
    gateVerifier: async () => passingMissionVerification(),
    executor: scheduledExecutor(ids, new Set(), log, active, peak),
  });
  assert.equal(report.status, 'pass', JSON.stringify(report.jobs));
  assert.deepEqual(report.jobs.map(({ jobId }) => jobId), ids);
  assert.ok(peak.value <= 2, `peak concurrency ${peak.value}`);
  assert.ok(log.indexOf('reviewed a') < log.indexOf('start b'));
  assert.ok(log.indexOf('reviewed c') < log.indexOf('start d'));
  assert.ok(log.indexOf('reviewed e') < log.indexOf('start f'));
});

test('never dispatches jobs that transitively depend on a failed job and keeps input order', { timeout: 30000 }, async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const ids = ['a', 'b', 'c', 'd'];
  const log: string[] = [];
  const report = await runMission({
    repoRoot, cacheRoot, routing, parallel: 3, maxFixRounds: 0,
    jobs: ids.map((id) => ({ id, role: 'implement', prompt: `Change for ${id}.` })),
    jobPaths: Object.fromEntries(ids.map((id) => [id, [`src/${id}.ts`]])),
    jobDependencies: { c: ['b'], b: ['a'] },
    gateVerifier: async () => passingMissionVerification(),
    executor: scheduledExecutor(ids, new Set(['a']), log, new Set(), { value: 0 }),
  });
  assert.equal(report.status, 'fail');
  assert.deepEqual(report.jobs.map(({ jobId, verdict }) => [jobId, verdict]), [['a', 'escalate'], ['b', 'escalate'], ['c', 'escalate'], ['d', 'approve']]);
  assert.deepEqual(log.filter((entry) => entry.startsWith('start')).sort(), ['start a', 'start d']);
  assert.match(report.jobs[1]?.summary ?? '', /dependency a did not pass/);
  assert.match(report.jobs[2]?.summary ?? '', /dependency b did not pass/);
  assert.equal(report.jobs[0]?.attempts.length, 1);
  assert.deepEqual(report.jobs[1]?.attempts, []);
  assert.deepEqual(report.jobs[2]?.attempts, []);
});

test('runs headless jobs up to the parallel limit and reports them in input order', { timeout: 10000 }, async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  let release: (() => void) | undefined;
  const thirdStarted = new Promise<void>((resolve) => { release = resolve; });
  const { events, executor } = recordingMissionExecutor(async (jobId) => {
    if (jobId === 'first') await thirdStarted;
    if (jobId === 'third') release?.();
  });
  const report = await runMission({
    repoRoot, cacheRoot, routing, jobs: orderedJobs, parallel: 2, executor, gateVerifier: async () => passingMissionVerification(),
  });
  assert.equal(report.status, 'pass', JSON.stringify(report.jobs));
  assert.deepEqual(report.jobs.map(({ jobId }) => jobId), ['first', 'second', 'third']);
  assert.ok(events.indexOf('review second') < events.indexOf('build third'));
  assert.ok(events.indexOf('build third') < events.indexOf('review first'));
});

test('gates and commits same-size changes even when Git stat metadata matches the index', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const { runId, jobs: [job] } = await prepareMission({ repoRoot, cacheRoot, routing, jobs: missionJobs });
  assert.ok(job);
  await execGit(repoRoot, ['config', 'core.trustctime', 'false']);
  const file = join(job.worktreePath, 'tracked.txt');
  const timestamp = new Date(Math.floor(Date.now() / 1000 - 10) * 1000);
  await utimes(file, timestamp, timestamp);
  await execGit(job.worktreePath, ['update-index', '--refresh']);
  const before = await stat(file);
  await writeFile(file, 'edit\n');
  await utimes(file, before.atime, before.mtime);
  const key = { runId, cacheRoot, jobId: job.jobId };
  const gate = await runMissionGate({
    ...key,
    executor: async ({ cwd, env }) => {
      const git = spawnSync('git', ['diff', '--cached', '--name-only', job.baseSha, '--'], {
        cwd, env: { ...process.env, ...env }, encoding: 'utf8',
      });
      assert.ifError(git.error);
      return { exitCode: git.status ?? 1, stdout: git.stdout, stderr: git.stderr };
    },
  });
  assert.equal(gate.checks[0]?.stdout, 'tracked.txt\n');
  assert.deepEqual(gate.diff.changedFiles, ['tracked.txt']);
  assert.equal(gate.status, 'fail');
  const verified = await runMissionGate({ ...key, gateVerifier: async () => passingMissionVerification() });
  assert.equal(verified.status, 'pass');
  const outcome = await finalizeMissionJob({ ...key, verdict: 'approve', summary: 'Reviewed' });
  assert.equal(await execGit(repoRoot, ['show', `${outcome.branchName}:tracked.txt`]), 'edit\n');
});

test('cleans up a wide parallel dispatch after its gates finish together', { timeout: 5000 }, async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const jobs = Array.from({ length: 12 }, (_, index) => ({ id: `parallel-${index}`, role: 'implement' }));
  const requestedJobIds = jobs.map(({ id }) => id);
  const gateJobIds: string[] = [];
  let release: (() => void) | undefined;
  const allGates = new Promise<void>((resolve) => { release = resolve; });
  const report = await dispatchAgentJobs({
    repoRoot, cacheRoot, routing, jobs, parallel: true,
    executor: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    gateVerifier: async ({ jobId }) => {
      gateJobIds.push(jobId);
      if (gateJobIds.length === jobs.length) release?.();
      await allGates;
      return { passed: true };
    },
  });
  assert.equal(report.status, 'pass', JSON.stringify(report.jobs.filter(({ status }) => status !== 'pass')));
  assert.equal(gateJobIds.length, jobs.length);
  assert.equal(new Set(gateJobIds).size, jobs.length);
  assert.deepEqual([...gateJobIds].sort(), [...requestedJobIds].sort());
  const dispatchOutcomes = report.jobs.map(({ jobId, status }) => ({ jobId, status })).sort((left, right) => left.jobId.localeCompare(right.jobId));
  assert.equal(new Set(report.jobs.map(({ jobId }) => jobId)).size, jobs.length);
  assert.deepEqual(dispatchOutcomes, [...requestedJobIds].map((jobId) => ({ jobId, status: 'pass' }))
    .sort((left, right) => left.jobId.localeCompare(right.jobId)));
  assert.equal(await execGit(repoRoot, ['branch', '--list', 'svega/dispatch/*']), '');
});

test('allows independent native sessions to finalize jobs concurrently', { timeout: 10000 }, async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const jobs = Array.from({ length: 8 }, (_, index) => ({ id: `native-${index}`, role: 'implement' }));
  const requestedJobIds = jobs.map(({ id }) => id);
  const run = await prepareMission({ repoRoot, cacheRoot, routing, jobs, executionMode: 'orchestrator-native' });
  const preparedJobIds = run.jobs.map(({ jobId }) => jobId);
  assert.equal(preparedJobIds.length, jobs.length);
  assert.equal(new Set(preparedJobIds).size, jobs.length);
  assert.deepEqual([...preparedJobIds].sort(), [...requestedJobIds].sort());
  const results = await Promise.allSettled(run.jobs.map(({ jobId }) => finalizeMissionJob({
    runId: run.runId, cacheRoot, jobId, verdict: 'reject', summary: 'Reviewed',
  })));
  const fulfilled = results.flatMap((result) => result.status === 'fulfilled' ? [result.value] : []);
  const failures = results.flatMap((result) => result.status === 'rejected' ? [String(result.reason)] : []);
  assert.deepEqual(failures, []);
  assert.equal(fulfilled.length, jobs.length);
  assert.equal(new Set(fulfilled.map(({ jobId }) => jobId)).size, jobs.length);
  assert.deepEqual(fulfilled.map(({ runId, jobId, verdict }) => ({ runId, jobId, verdict }))
    .sort((left, right) => left.jobId.localeCompare(right.jobId)),
  [...requestedJobIds].map((jobId) => ({ runId: run.runId, jobId, verdict: 'reject' }))
    .sort((left, right) => left.jobId.localeCompare(right.jobId)));
  assert.equal(await execGit(repoRoot, ['branch', '--list', 'svega/mission/*']), '');
  for (const { worktreePath } of run.jobs) await assert.rejects(realpath(worktreePath), { code: 'ENOENT' });
  const outcomes = await readOutcomeTrail(join(cacheRoot, 'runs', run.runId, 'outcomes'));
  assert.equal(outcomes.length, jobs.length);
  assert.equal(new Set(outcomes.map(({ jobId }) => jobId)).size, jobs.length);
  assert.deepEqual(outcomes.map(({ runId, jobId, status }) => ({ runId, jobId, status }))
    .sort((left, right) => left.jobId.localeCompare(right.jobId)),
  [...requestedJobIds].map((jobId) => ({ runId: run.runId, jobId, status: 'failed' }))
    .sort((left, right) => left.jobId.localeCompare(right.jobId)));
});

test('default agent dispatcher strips receipt signing keys from child environments', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const binDir = join(cacheRoot, 'fake-bin');
  await mkdir(binDir, { recursive: true });
  const scriptPath = join(binDir, 'codex-probe.mjs');
  await writeFile(scriptPath, `process.stdout.write(JSON.stringify([
  'SVEGA_SIGNING_KEY' in process.env,
  'SVEGA_VERIFIER_SIGNING_KEY' in process.env,
  'SVEGA_ROOT_SIGNING_KEY' in process.env,
]));\n`);
  if (process.platform === 'win32') {
    await writeFile(join(binDir, 'codex.cmd'), `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`);
  } else {
    const shim = join(binDir, 'codex');
    await writeFile(shim, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`);
    await chmod(shim, 0o755);
  }
  const previous = {
    PATH: process.env.PATH,
    SVEGA_SIGNING_KEY: process.env.SVEGA_SIGNING_KEY,
    SVEGA_VERIFIER_SIGNING_KEY: process.env.SVEGA_VERIFIER_SIGNING_KEY,
    SVEGA_ROOT_SIGNING_KEY: process.env.SVEGA_ROOT_SIGNING_KEY,
  };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.PATH = `${binDir}${delimiter}${previous.PATH ?? ''}`;
  process.env.SVEGA_SIGNING_KEY = 'secret-a';
  process.env.SVEGA_VERIFIER_SIGNING_KEY = 'secret-b';
  process.env.SVEGA_ROOT_SIGNING_KEY = 'secret-c';

  const report = await dispatchAgentJobs({
    repoRoot, cacheRoot, routing, jobs: [{ id: 'scrub', role: 'implement', prompt: 'Check env' }],
    gateVerifier: async () => ({ passed: true }),
  });
  assert.equal(report.status, 'pass', JSON.stringify(report.jobs));
  assert.equal(report.jobs[0]?.attempts[0]?.execution.stdout.trim(), '[false,false,false]');
});
