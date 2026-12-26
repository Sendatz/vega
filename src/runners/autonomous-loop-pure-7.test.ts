import assert from 'node:assert/strict';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { execGit } from '../core/git.js';
import { mergePolicyPacks } from '../core/policy-pack.js';
import { finalizeMissionJob, prepareMission, runMissionGate } from './mission.js';
import { formatScoutReportText, runScout } from './scout.js';
import {
  enterAutonomousLoopGitEnv,
  fixture,
  leaveAutonomousLoopGitEnv,
  missionJobs,
  passingMissionVerification,
  routing,
} from './autonomous-loop.test.fixture.js';

before(() => enterAutonomousLoopGitEnv());
after(() => leaveAutonomousLoopGitEnv());

test('discovers candidates across four read-only lenses and flags Policy Pack risks', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  await writeFile(join(repoRoot, 'large.ts'), `${'export const value = 0;\n'.repeat(410)}// @ts-ignore\n`);
  await execGit(repoRoot, ['add', 'large.ts']);
  await execGit(repoRoot, ['commit', '-qm', 'Add a large module']);
  const backlogPath = join(repoRoot, 'backlog.json');
  await writeFile(backlogPath, JSON.stringify({ tickets: [{ id: 'T-1', title: 'Fix retry path', command: 'reset queue' }] }));
  const policy = mergePolicyPacks([], { overlay: { guard: {
    protectedPaths: [{ id: 'guard-file', pattern: 'large.ts', reason: 'Sensitive', suggestedCommand: 'review' }],
    blockedCommands: [{ id: 'guard-command', match: '^reset ', isRegex: true, reason: 'Sensitive', suggestedCommand: 'review' }],
  } } });
  const report = await runScout({
    repoRoot, backlogPath, policy, businessContext: 'Reduce retry failures',
    staticFindings: [{ tool: 'tsc', ruleId: 'TS1', file: 'tracked.txt', line: 1, severity: 'error', message: 'Static failure' }],
    impactAnalyzer: async ({ businessContext }) => [{ id: 'impact', title: businessContext ?? '' }],
  });
  assert.deepEqual(new Set(report.candidates.map(({ lens }) => lens)), new Set(['bugs', 'tickets', 'tech-debt', 'impact']));
  assert.ok(report.candidates.some(({ lens, title }) => lens === 'bugs' && title.includes('Static failure')));
  assert.ok(report.candidates.some(({ lens, risk, title }) => lens === 'bugs' && risk === 'high' && title.includes('directive')));
  assert.ok(report.candidates.some(({ lens, requiresHumanApproval }) => lens === 'tickets' && requiresHumanApproval));
  assert.ok(report.candidates.some(({ lens, evidence }) => lens === 'tech-debt' && evidence.some((item) => item.includes('commit'))));
  assert.match(formatScoutReportText(report), /Reduce retry failures/);
  assert.equal(await execGit(repoRoot, ['status', '--porcelain']), '?? backlog.json\n');
  await assert.rejects(realpath(cacheRoot), { code: 'ENOENT' });
  const fetched = await runScout({ repoRoot, lenses: ['tickets'], ticketFetcher: async () => [{ id: 'T-2', title: 'Fetched ticket' }] });
  assert.deepEqual(fetched.candidates.map(({ id }) => id), ['tickets:T-2']);
});

test('records the base and committed head with gate evidence in the mission outcome', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const { runId, jobs: [job] } = await prepareMission({ repoRoot, cacheRoot, routing, jobs: missionJobs });
  assert.ok(job);
  await writeFile(join(job.worktreePath, 'tracked.txt'), 'reviewed change\n');
  const key = { runId, cacheRoot, jobId: job.jobId };
  await runMissionGate({ ...key, gateVerifier: async () => passingMissionVerification('Policy checks passed') });
  const approval = { ...key, verdict: 'approve', summary: 'Reviewed' } as const;
  const outcome = await finalizeMissionJob(approval);
  const headSha = (await execGit(repoRoot, ['rev-parse', job.branchName])).trim();
  assert.notEqual(headSha, job.baseSha);
  assert.equal(outcome.baseSha, job.baseSha);
  assert.equal(outcome.headSha, headSha);
  assert.match(outcome.gateSummary, /Policy checks passed/);
  const persisted: unknown = JSON.parse(await readFile(join(cacheRoot, 'runs', runId, 'job-1', 'finalize.json'), 'utf8'));
  assert.deepEqual(persisted, outcome);
});

test('gates a prepared job and reports diff evidence while enforcing workflow trust and order', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const policy = mergePolicyPacks([], { overlay: { tests: {
    unit: { command: 'unit test' }, 'migration-check': { command: 'private test' },
  } } });
  const { runId, jobs: [job] } = await prepareMission({
    repoRoot, cacheRoot, jobs: missionJobs, routing, policy, testMode: 'migration-check',
  });
  assert.ok(job);
  await writeFile(join(job.worktreePath, 'tracked.txt'), 'updated\n');
  await writeFile(join(job.worktreePath, 'new.txt'), 'new\n');
  const commands: string[] = [];
  const passingTap = 'TAP version 13\n# Subtest: adds\nok 1 - adds\n  ---\n  duration_ms 0.3\n  ...\n1..1\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 3\n';
  const inputs: Parameters<typeof runMissionGate>[0] = {
    runId, jobId: job.jobId, cacheRoot, svegaBin: 'test-svega',
    executor: async ({ command, args, cwd }) => {
      assert.equal(cwd, job.worktreePath);
      commands.push(`${command} ${args.join(' ')}`);
      return { exitCode: 0, stdout: args[0] === 'test' ? passingTap : 'evidence', stderr: '' };
    },
    postCheckWorkflows: [
      { id: 'pr', stage: 'pre-pr', command: 'verify pr', required: true },
      { id: 'optional', stage: 'post-build', command: 'skip optional', required: false },
      { id: 'before', stage: 'pre-build', command: 'skip pre-build', required: true },
      { id: 'build', stage: 'post-build', command: 'verify build', required: true },
    ],
  };
  const untrusted = await runMissionGate({ ...inputs, trustStatus: 'changed' });
  assert.equal(untrusted.status, 'fail');
  assert.deepEqual(commands, [`test-svega check --base ${job.baseSha}`, 'test-svega test --mode migration-check']);
  commands.length = 0;
  const trusted = await runMissionGate({ ...inputs, trustStatus: 'trusted' });
  assert.equal(trusted.status, 'pass');
  const shell = process.platform === 'win32' ? `${process.env.ComSpec || 'cmd.exe'} /d /s /c` : 'sh -c';
  assert.deepEqual(commands, [
    `test-svega check --base ${job.baseSha}`, 'test-svega test --mode migration-check', `${shell} verify build`, `${shell} verify pr`,
  ]);
  assert.deepEqual(trusted.diff.changedFiles, ['new.txt', 'tracked.txt']);
  assert.ok(trusted.checks.some(({ stdout }) => stdout === 'evidence'));
});
