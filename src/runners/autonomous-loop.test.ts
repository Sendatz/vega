import assert from 'node:assert/strict';

import { spawnSync } from 'node:child_process';

import { chmod, mkdir, readFile, realpath, stat, symlink, utimes, writeFile } from 'node:fs/promises';

import { delimiter, join } from 'node:path';

import test, { after, before } from 'node:test';

import { loadExtensionsConfig, resolveRepoExtensions } from '../core/extensions.js';

import { execGit } from '../core/git.js';

import { readOutcomeTrail } from '../core/outcome-trail.js';

import { mergePolicyPacks } from '../core/policy-pack.js';

import { dispatchAgentJobs } from './agent-dispatch.js';

import { finalizeMissionJob, formatMissionReportText, prepareMission, runMission, runMissionGate } from './mission.js';

import { enterAutonomousLoopGitEnv, fixture, leaveAutonomousLoopGitEnv, missionJobs, orderedJobs, passingMissionVerification, recordingMissionExecutor, routing, scheduledExecutor } from './autonomous-loop.test.fixture.js';

before(() => enterAutonomousLoopGitEnv());

after(() => leaveAutonomousLoopGitEnv());

test('reports required mission procedures missing when their files are unavailable or escape their roots', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const packDir = join(cacheRoot, 'pack');
  const outside = join(cacheRoot, 'outside.md');
  await mkdir(packDir, { recursive: true });
  await writeFile(outside, 'Content outside both procedure roots.\n');
  await symlink(outside, join(repoRoot, 'BUILD.md'));
  await symlink('..', join(packDir, 'redirect'));
  await execGit(repoRoot, ['add', 'BUILD.md']);
  await execGit(repoRoot, ['commit', '-qm', 'Link a procedure']);
  const policy = mergePolicyPacks([{
    source: 'fixture:procedures', packDir,
    manifest: {
      version: 1, id: 'procedures', name: 'Procedures', scope: 'team',
      skills: [
        { id: 'verify', path: 'redirect/outside.md', stage: 'pre-pr', required: true },
        { id: 'absent', path: 'ABSENT.md', stage: 'any', required: true },
      ],
      conventions: [{ id: 'style', path: 'redirect/outside.md', stage: 'any' }],
    },
  }]);
  const extensionsFile = join(cacheRoot, 'extensions.json');
  await writeFile(extensionsFile, JSON.stringify({
    version: 1, workflows: [], conventions: [],
    skills: [
      { id: 'build', path: join(repoRoot, 'BUILD.md'), stage: 'pre-build', required: true },
      { id: 'configured', path: outside, stage: 'pre-build', required: true,
        origin: { packId: 'procedures', scope: 'team', packDir: cacheRoot } },
    ],
  }));
  const extensions = resolveRepoExtensions(repoRoot, loadExtensionsConfig(extensionsFile));
  const { jobs: [job] } = await prepareMission({ repoRoot, cacheRoot, jobs: missionJobs, routing, policy, extensions });
  assert.ok(job);
  assert.match(job.builderPrompt, /Skill build \[pre-build, required\]: missing or unreadable/);
  assert.match(job.builderPrompt, /Skill configured \[pre-build, required\]: missing or unreadable/);
  assert.match(job.verifierPrompt, /Skill verify \[pre-pr, required\]: missing or unreadable/);
  for (const prompt of [job.builderPrompt, job.verifierPrompt]) {
    assert.match(prompt, /Skill absent \[any, required\]: missing or unreadable/);
    assert.match(prompt, /Convention style \[any\]: missing or unreadable/);
    assert.doesNotMatch(prompt, /Content outside both procedure roots/);
    assert.match(prompt, /Report any missing or unreadable required procedure as missing and leave it incomplete/);
  }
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
  await assert.rejects(execGit(repoRoot, ['show-ref', '--verify', `refs/heads/${rejected.branchName}`]));
  await assert.rejects(realpath(rejected.worktreePath), { code: 'ENOENT' });
  assert.deepEqual((await readOutcomeTrail(join(cacheRoot, 'runs', runId, 'outcomes'))).map(({ jobId, status }) => [jobId, status]), [
    [accepted.jobId, 'succeeded'], [rejected.jobId, 'failed'],
  ]);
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
  await assert.rejects(execGit(repoRoot, ['show-ref', '--verify', `refs/heads/${exhausted.branchName}`]));
  assert.match(formatMissionReportText(report), /unfixable.*escalate/);
});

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

test('serializes respelled and unsafe path scopes through the mission runner', { timeout: 30000 }, async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const ids = ['a', 'b', 'c'];
  const log: string[] = [];
  const peak = { value: 0 };
  const report = await runMission({
    repoRoot, cacheRoot, routing, parallel: 3, maxFixRounds: 0,
    jobs: ids.map((id) => ({ id, role: 'implement', prompt: `Change for ${id}.` })),
    jobDependencies: {},
    jobPaths: { a: ['src/./shared.ts'], b: ['src/shared.ts'], c: ['docs/../src/shared.ts'] },
    gateVerifier: async () => passingMissionVerification(),
    executor: scheduledExecutor(ids, new Set(), log, new Set(), peak),
  });
  assert.equal(report.status, 'pass', JSON.stringify(report.jobs));
  assert.deepEqual(log, ids.flatMap((id) => [`start ${id}`, `reviewed ${id}`]));
  assert.equal(peak.value, 1);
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
  const fallback = setTimeout(() => release?.(), 1000);
  t.after(() => clearTimeout(fallback));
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
