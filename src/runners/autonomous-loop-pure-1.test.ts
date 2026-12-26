import assert from 'node:assert/strict';

import { readFile, writeFile } from 'node:fs/promises';

import { join, sep } from 'node:path';

import test, { after, before } from 'node:test';

import { execGit } from '../core/git.js';

import { mergePolicyPacks } from '../core/policy-pack.js';

import { dispatchAgentJobs, parseJobsManifest } from './agent-dispatch.js';

import { loadPreparedMissionRun, prepareMission, runMission } from './mission.js';

import { enterAutonomousLoopGitEnv, fixture, leaveAutonomousLoopGitEnv, missionJobs, routing } from './autonomous-loop.test.fixture.js';

before(() => enterAutonomousLoopGitEnv());

after(() => leaveAutonomousLoopGitEnv());

test('parses a jobs manifest and rejects malformed or duplicate jobs', () => {
  const job = { id: 'fix', role: 'implement', prompt: 'Fix the regression' };
  assert.deepEqual(parseJobsManifest(JSON.stringify({ jobs: [job] })), [job]);
  assert.deepEqual(parseJobsManifest(JSON.stringify([job])), [job]);
  assert.throws(() => parseJobsManifest('{'), /JSON/);
  assert.throws(() => parseJobsManifest('{"jobs":[{"id":"fix"}]}'), /role/);
  assert.throws(() => parseJobsManifest(JSON.stringify([job, job])), /Duplicate job ID/);
});

test('parses job scheduling fields and rejects unsafe paths, unknown dependencies and cycles', () => {
  const base = { id: 'base', role: 'implement', ownedPaths: ['src/a.ts', 'docs/', 'app/[id]/page.tsx'], features: ['auth'], resources: ['db'] };
  const next = { id: 'next', role: 'implement', dependsOn: ['base'], ownedPaths: [] };
  assert.deepEqual(parseJobsManifest(JSON.stringify([base, next])), [base, next]);
  const rejects = (message: RegExp, fields: object) =>
    assert.throws(() => parseJobsManifest(JSON.stringify([{ ...base, ...fields }])), message, JSON.stringify(fields));
  for (const field of ['ownedPaths', 'dependsOn', 'features', 'resources']) {
    for (const value of ['src', null, [''], [' '], [1], {}]) rejects(new RegExp(`${field} for job base`), { [field]: value });
  }
  for (const path of ['/etc/passwd', 'C:/x', 'c:x', '\\\\host\\share', '..', '../x', 'src/../x', './x', '.', 'a/./b', 'a//b', 'a\\b',
    ' src', 'src ', 'src/*', 'src/?.ts', 'a\nb']) {
    rejects(/ownedPaths for job base/, { ownedPaths: [path] });
  }
  rejects(/unknown task: missing/, { dependsOn: ['missing'] });
  rejects(/depends on itself/, { dependsOn: ['base'] });
  assert.throws(() => parseJobsManifest(JSON.stringify([{ ...base, dependsOn: ['next'] }, next])), /dependency cycle/);
});

test('dispatches in parallel cache worktrees and escalates a gate failure', { timeout: 5000 }, async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const initialWorktrees = new Set<string>();
  let release: (() => void) | undefined;
  const bothStarted = new Promise<void>((resolve) => { release = resolve; });
  const report = await dispatchAgentJobs({
    repoRoot, cacheRoot, parallel: 2, isolateWorktrees: true,
    jobs: [{ id: 'repair', role: 'implement' }, { id: 'other', role: 'implement' }],
    routing: { ...routing, escalation: { afterFailures: 1, target: 'reviewer' } },
    executor: async ({ command, cwd }) => {
      if (command === 'codex') {
        initialWorktrees.add(cwd);
        if (initialWorktrees.size === 2) release?.();
        await bothStarted;
      }
      await writeFile(join(cwd, 'tracked.txt'), `${command}\n`);
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    gateVerifier: async ({ jobId, worktreePath }) => ({
      passed: jobId !== 'repair' || (await readFile(join(worktreePath, 'tracked.txt'), 'utf8')) === 'claude\n',
    }),
  });
  assert.equal(report.status, 'pass', JSON.stringify(report.jobs));
  assert.deepEqual(report.jobs.map(({ jobId, attempts }) => [jobId, attempts.map(({ targetId }) => targetId)]), [
    ['repair', ['builder', 'reviewer']], ['other', ['builder']],
  ]);
  assert.equal(initialWorktrees.size, 2);
  for (const cwd of initialWorktrees) {
    assert.ok(cwd.replaceAll('\\', '/').startsWith(`${cacheRoot.replaceAll('\\', '/')}/worktrees/dispatch/`));
    await assert.rejects(readFile(join(cwd, 'tracked.txt')), { code: 'ENOENT' });
  }
  assert.equal(await execGit(repoRoot, ['status', '--porcelain']), '');
});

test('feeds structured findings and non-line gate failures into the retry round', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const builderPrompts: string[] = [];
  const policy = mergePolicyPacks([], { overlay: { tests: { unit: { command: 'unit test' } } } });
  const report = await runMission({
    repoRoot, cacheRoot, routing, policy, testMode: 'unit', jobs: missionJobs, maxFixRounds: 1,
    gateVerifier: async () => ({
      passed: false,
      summary: 'Static checks failed; model check failed without line findings',
      checks: [
        {
          tool: 'tsc', mode: 'diff-lines', status: 'fail', durationMs: 1, suppressedBaselineCount: 0, command: 'tsc',
          blocking: [{
            tool: 'tsc', ruleId: 'TS2322', file: 'src/retry.ts', line: 12, column: 5, severity: 'error',
            message: 'Type mismatch', fixHint: 'Return a number',
          }],
        },
      ],
    }),
    runTestMode: async () => ({ exitCode: 1, stdout: '', stderr: 'unit test: expected 3 retries' }),
    executor: async ({ command, stdin }) => {
      assert.equal(command, 'codex');
      builderPrompts.push(stdin ?? '');
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(report.status, 'fail');
  const retry = builderPrompts[1] ?? '';
  assert.ok(retry.includes('Fix 1 finding:\nsrc/retry.ts\n  12:5 [tsc TS2322] Type mismatch Hint: Return a number'), retry);
  assert.match(retry, /check: Static checks failed; model check failed without line findings/);
  assert.match(retry, /test: unit test: expected 3 retries/);
});

test('prepares a persistent native plan with isolated jobs and policy-aware prompts', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  await writeFile(join(repoRoot, 'CONVENTIONS.md'), 'Use explicit retry limits.\n');
  await execGit(repoRoot, ['add', 'CONVENTIONS.md']);
  await execGit(repoRoot, ['commit', '-qm', 'Add conventions']);
  const policy = mergePolicyPacks([], { overlay: {
    conventions: [{ id: 'style', path: 'CONVENTIONS.md', stage: 'pre-build' }],
    reviewCriteria: [{ id: 'retry', title: 'Retry bounds', description: 'Prove retries are bounded.', severity: 'blocking' }],
  } });
  const prepared = await prepareMission({
    repoRoot, cacheRoot, jobs: missionJobs, routing, policy, executionMode: 'harness-native',
    pstackState: { enabled: true, detected: true, mode: 'on', source: 'cli' },
  });
  assert.deepEqual(await loadPreparedMissionRun(cacheRoot, prepared.runId), prepared);
  assert.equal(prepared.executionMode, 'harness-native');
  assert.equal(prepared.keepBranches, 'verified-only');
  const job = prepared.jobs[0];
  assert.ok(job);
  assert.equal(job.jobId, 'repair/api');
  assert.equal(job.branchName, (await execGit(job.worktreePath, ['branch', '--show-current'])).trim());
  assert.equal(job.baseSha, (await execGit(repoRoot, ['rev-parse', 'HEAD'])).trim());
  assert.ok(job.worktreePath.startsWith(join(cacheRoot, 'worktrees', 'mission') + sep));
  assert.match(job.builderPrompt, /pstack is enabled/);
  assert.match(job.builderPrompt, /Use explicit retry limits/);
  assert.match(job.verifierPrompt, /blocking.*Retry bounds.*Prove retries are bounded/);
  assert.match(job.verifierPrompt, /Cite concrete evidence.*repo.*procedures.*convention compliance/);
  assert.equal(job.builderTarget.id, 'builder');
  assert.equal(job.verifierTarget.id, 'reviewer');
  const disabled = await prepareMission({
    repoRoot, cacheRoot, jobs: missionJobs, routing, executionMode: 'orchestrator-native',
    pstackState: { enabled: false, detected: true, mode: 'off', source: 'cli' },
  });
  assert.match(disabled.jobs[0]?.builderPrompt ?? '', /pstack is disabled/);
  assert.equal(await execGit(repoRoot, ['status', '--porcelain']), '');
});
