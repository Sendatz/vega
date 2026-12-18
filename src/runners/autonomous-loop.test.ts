import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import type { TestContext } from 'node:test';
import type { AgentRoutingConfig } from '../core/agent-router.js';
import { copyTemplateDirSync } from '../core/cache.js';
import type { RatchetedCheckResult } from '../types.js';
import { loadExtensionsConfig, resolveRepoExtensions } from '../core/extensions.js';
import { execGit } from '../core/git.js';
import { readOutcomeTrail } from '../core/outcome-trail.js';
import { mergePolicyPacks } from '../core/policy-pack.js';
import { dispatchAgentJobs, parseJobsManifest } from './agent-dispatch.js';
import { finalizeMissionJob, formatMissionReportText, loadPreparedMissionRun, prepareMission, runMission, runMissionGate } from './mission.js';
import { formatScoutReportText, runScout } from './scout.js';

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

const routing: AgentRoutingConfig = {
  version: 1,
  targets: [{ id: 'builder', harness: 'codex' }, { id: 'reviewer', harness: 'claude' }],
  strategy: { kind: 'by-role', roles: { implement: 'builder', review: 'reviewer' }, fallback: 'builder' },
};

let cachedLoopRepoTemplate: string | undefined;

function ensureLoopRepoTemplate(): string {
  if (cachedLoopRepoTemplate === undefined) {
    const tplRoot = realpathSync(mkdtempSync(join(tmpdir(), 'svega-loop-tpl-')));
    process.once('exit', () => {
      try {
        rmSync(tplRoot, { recursive: true, force: true });
      } catch {}
    });
    const tplRepo = join(tplRoot, 'repo');
    mkdirSync(tplRepo);
    const gitEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ATTR_NOSYSTEM: '1',
    };
    execFileSync('git', ['init', '--template=', '-qb', 'main'], { cwd: tplRepo, env: gitEnv });
    execFileSync('git', ['config', 'user.name', 'Loop Test'], { cwd: tplRepo, env: gitEnv });
    execFileSync('git', ['config', 'user.email', 'loop@example.test'], { cwd: tplRepo, env: gitEnv });
    writeFileSync(join(tplRepo, 'tracked.txt'), 'base\n');
    execFileSync('git', ['add', '.'], { cwd: tplRepo, env: gitEnv });
    execFileSync('git', ['commit', '-qm', 'Base'], { cwd: tplRepo, env: gitEnv });
    cachedLoopRepoTemplate = tplRepo;
  }
  return cachedLoopRepoTemplate;
}

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'svega-loop-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const repoRoot = join(directory, 'repo');
  const cacheRoot = join(directory, 'cache');
  copyTemplateDirSync(ensureLoopRepoTemplate(), repoRoot);
  return { repoRoot, cacheRoot };
}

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
    assert.ok(cwd.startsWith(`${cacheRoot}/worktrees/dispatch/`));
    await assert.rejects(readFile(join(cwd, 'tracked.txt')), { code: 'ENOENT' });
  }
  assert.equal(await execGit(repoRoot, ['status', '--porcelain']), '');
});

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

const missionJobs = [{ id: 'repair/api', role: 'implement', prompt: 'Fix retry behavior' }];

const successfulExerciseCheck: RatchetedCheckResult = {
  tool: 'node-test', mode: 'diff-files', status: 'pass', durationMs: 1,
  blocking: [], suppressedBaselineCount: 0, command: 'node --test', execution: 'success',
};

function passingMissionVerification(summary?: string): {
  readonly passed: true;
  readonly summary?: string;
  readonly checks: readonly RatchetedCheckResult[];
} {
  return {
    passed: true,
    ...(summary === undefined ? {} : { summary }),
    checks: [successfulExerciseCheck],
  };
}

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
  assert.ok(job.worktreePath.startsWith(`${cacheRoot}/worktrees/mission/`));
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

test('chooses a configured verify target when review would fall back to the builder', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const options = { repoRoot, cacheRoot, jobs: missionJobs };
  const configured: AgentRoutingConfig = {
    ...routing,
    targets: [...routing.targets, { id: 'verifier', harness: 'gemini' }],
    strategy: { kind: 'by-role', roles: { verify: 'verifier' }, fallback: 'builder' },
  };
  const plan = await prepareMission({ ...options, routing: configured });
  assert.equal(plan.jobs[0]?.builderTarget.id, 'builder');
  assert.equal(plan.jobs[0]?.verifierTarget.id, 'verifier');
  const fixed = await prepareMission({ ...options, routing: { ...routing, strategy: { kind: 'fixed', target: 'builder' } } });
  assert.equal(fixed.jobs[0]?.verifierTarget.id, 'reviewer');
});

test('requires a distinct mission verifier in strict mode and preserves explicit routing otherwise', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const explicitReview: AgentRoutingConfig = {
    ...routing, strategy: { kind: 'by-role', roles: { review: 'builder' }, fallback: 'builder' },
  };
  const [builder] = routing.targets;
  assert.ok(builder);
  const options = { repoRoot, cacheRoot, routing: explicitReview, jobs: missionJobs };
  const oneTarget = { ...explicitReview, targets: [builder] };
  const strict = { ...options, requireDistinctVerifier: true };
  await assert.rejects(prepareMission({ ...strict, routing: oneTarget }), /independent verifier distinct from the builder/);
  await assert.rejects(prepareMission({ ...strict, verifierTarget: builder }), /independent verifier distinct from the builder/);
  assert.equal((await prepareMission(strict)).jobs[0]?.verifierTarget.id, 'reviewer');
  assert.equal((await prepareMission(options)).jobs[0]?.verifierTarget.id, 'builder');
  assert.equal((await prepareMission({ ...options, routing: oneTarget })).jobs[0]?.verifierTarget.id, 'builder');
  assert.equal((await prepareMission({ ...options, routing, verifierTarget: builder })).jobs[0]?.verifierTarget.id, 'builder');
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
  assert.deepEqual(commands, [
    `test-svega check --base ${job.baseSha}`, 'test-svega test --mode migration-check', 'sh -c verify build', 'sh -c verify pr',
  ]);
  assert.deepEqual(trusted.diff.changedFiles, ['new.txt', 'tracked.txt']);
  assert.ok(trusted.checks.some(({ stdout }) => stdout === 'evidence'));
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

test('requires distinct supplied identities for mission approval', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const { runId, jobs: [job] } = await prepareMission({ repoRoot, cacheRoot, routing, jobs: missionJobs });
  assert.ok(job);
  const key = { runId, cacheRoot, jobId: job.jobId };
  await runMissionGate({ ...key, gateVerifier: async () => passingMissionVerification() });
  const approval = { ...key, verdict: 'approve', summary: 'Reviewed', ownerId: 'builder' } as const;
  const selfApproval = { ...approval, verifierId: ' builder ' };
  const independentApproval = { ...approval, verifierId: 'reviewer' };
  await assert.rejects(finalizeMissionJob(selfApproval),
    /Mission approval requires an independent verifier distinct from the builder/);
  const outcome = await finalizeMissionJob(independentApproval);
  assert.equal(outcome.verdict, 'approve');
  await assert.rejects(finalizeMissionJob(selfApproval), /independent verifier/);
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

test('runs disjoint mission jobs in one wave and holds overlapping jobs for the next', { timeout: 20000 }, async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const ids = ['job-1', 'job-2', 'job-3'];
  const events: string[] = [];
  const jobByWorktree = new Map<string, string>();
  let release: (() => void) | undefined;
  const bothStarted = new Promise<void>((resolve) => { release = resolve; });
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
      if (id === 'job-2') await delay(500);
      events.push(`reviewed ${id}`);
      return { exitCode: 0, stdout: JSON.stringify({ verdict: 'approve', summary: 'Approved' }), stderr: '' };
    },
  });
  assert.equal(report.status, 'pass', JSON.stringify(report.jobs));
  assert.deepEqual(events.slice(0, 2).sort(), ['start job-1', 'start job-2']);
  assert.deepEqual(events.slice(2), ['reviewed job-1', 'reviewed job-2', 'start job-3', 'reviewed job-3']);
  assert.deepEqual(report.jobs.map(({ jobId }) => jobId), ids);
});

function scheduledExecutor(ids: readonly string[], reject: ReadonlySet<string>, log: string[], active: Set<string>, peak: { value: number }) {
  const jobByWorktree = new Map<string, string>();
  return async ({ command, stdin, cwd }: { command: string; stdin?: string; cwd: string }) => {
    if (command === 'codex') {
      const id = ids.find((candidate) => stdin?.includes(`Change for ${candidate}.`));
      assert.ok(id);
      jobByWorktree.set(cwd, id);
      log.push(`start ${id}`);
      active.add(id);
      peak.value = Math.max(peak.value, active.size);
      await delay(40);
      await writeFile(join(cwd, 'tracked.txt'), `${id}\n`);
      return { exitCode: 0, stdout: '', stderr: '' };
    }
    const id = jobByWorktree.get(cwd);
    assert.ok(id);
    active.delete(id);
    log.push(`reviewed ${id}`);
    const verdict = reject.has(id) ? { verdict: 'reject', summary: 'Rejected', blockingReasons: ['no'] } : { verdict: 'approve', summary: 'Approved' };
    return { exitCode: 0, stdout: JSON.stringify(verdict), stderr: '' };
  };
}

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

test('rejects invalid schedules before preparing any worktree', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const jobs = [{ id: 'a', role: 'implement' as const }, { id: 'b', role: 'implement' as const }];
  const base = { repoRoot, cacheRoot, routing, jobs, executor: async () => ({ exitCode: 0, stdout: '', stderr: '' }) };
  await assert.rejects(runMission({ ...base, jobDependencies: { a: ['b'], b: ['a'] } }), /cycle/);
  await assert.rejects(runMission({ ...base, jobDependencies: { a: ['missing'] } }), /unknown task: missing/);
  await assert.rejects(runMission({ ...base, jobDependencies: { a: ['a'] } }), /depends on itself/);
  await assert.rejects(runMission({ ...base, jobFeatures: { ghost: ['x'] } }), /jobFeatures names unknown job: ghost/);
  await assert.rejects(runMission({ ...base, jobResources: { a: [' '] } }), /blank feature or resource/);
  await assert.rejects(stat(cacheRoot));
});

test('checks path map job ids before preparation once dependencies, features, or resources are declared', { timeout: 30000 }, async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const jobs = [{ id: 'a', role: 'implement' as const }, { id: 'b', role: 'implement' as const }];
  const calls: string[] = [];
  const base = {
    repoRoot, cacheRoot, routing, jobs, maxFixRounds: 0,
    gateVerifier: async () => { calls.push('gate'); return passingMissionVerification(); },
    executor: async ({ command }: { command: string }) => {
      calls.push(command);
      return { exitCode: 0, stdout: JSON.stringify({ verdict: 'approve', summary: 'Approved' }), stderr: '' };
    },
  };
  const jobPaths = { a: ['src/a.ts'], typo: ['src/b.ts'] };
  for (const mode of [{ jobDependencies: {} }, { jobFeatures: {} }, { jobResources: {} }]) {
    await assert.rejects(runMission({
      ...base, ...mode, jobPaths, resolveJobPolicy: async (): Promise<never> => { calls.push('prepare'); throw new Error('prepared'); },
    }), /jobPaths names unknown job: typo/);
  }
  assert.deepEqual(calls, []);
  await assert.rejects(stat(cacheRoot));
  const known = await runMission({ ...base, jobDependencies: { b: ['a'] }, jobPaths: { a: ['src/a.ts'], b: ['src/b.ts'] } });
  assert.deepEqual(known.jobs.map(({ jobId, attempts }) => [jobId, attempts.length]), [['a', 1], ['b', 1]]);
  const legacy = await runMission({ ...base, jobPaths });
  assert.deepEqual(legacy.jobs.map(({ jobId, attempts }) => [jobId, attempts.length]), [['a', 1], ['b', 1]]);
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

test('treats a job id naming a prototype key as having no declared paths', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const { executor } = recordingMissionExecutor(async () => undefined);
  const report = await runMission({
    repoRoot, cacheRoot, routing, jobs: [{ id: 'constructor', role: 'implement' }], jobPaths: {},
    executor, gateVerifier: async () => passingMissionVerification(),
  });
  assert.equal(report.status, 'pass', JSON.stringify(report.jobs));
});

test('blocks changes outside the mission scope budget before invoking the verifier', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const calls: string[] = [];
  const report = await runMission({
    repoRoot, cacheRoot, routing, jobs: missionJobs, maxFixRounds: 0,
    scopeBudget: { allowedPaths: ['allowed.txt'] },
    gateVerifier: async () => passingMissionVerification(),
    executor: async ({ command, cwd }) => {
      calls.push(command);
      if (command === 'codex') await writeFile(join(cwd, 'disallowed.txt'), 'outside\n');
      return { exitCode: 0, stdout: JSON.stringify({ verdict: 'approve', summary: 'Approved' }), stderr: '' };
    },
  });
  assert.equal(report.status, 'fail');
  assert.deepEqual(report.jobs[0]?.attempts.map(({ stage, summary, blockingReasons }) => ({ stage, summary, blockingReasons })), [
    { stage: 'gate', summary: 'Mission scope budget exceeded', blockingReasons: ['disallowed.txt: not-allowed'] },
  ]);
  assert.deepEqual(calls, ['codex']);
});

test('ignores Git evidence forged on the mission scope budget object', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const report = await runMission({
    repoRoot, cacheRoot, routing, jobs: missionJobs, maxFixRounds: 0,
    scopeBudget: Object.assign({ allowedPaths: ['allowed.txt'] }, { changedFiles: ['allowed.txt'], changedLineCount: 1 }),
    gateVerifier: async () => passingMissionVerification(),
    executor: async ({ command, cwd }) => {
      if (command === 'codex') await writeFile(join(cwd, 'disallowed.txt'), 'outside\n');
      return { exitCode: 0, stdout: JSON.stringify({ verdict: 'approve', summary: 'Approved' }), stderr: '' };
    },
  });
  assert.equal(report.status, 'fail');
  assert.deepEqual(report.jobs[0]?.attempts.map(({ summary, blockingReasons }) => ({ summary, blockingReasons })), [
    { summary: 'Mission scope budget exceeded', blockingReasons: ['disallowed.txt: not-allowed'] },
  ]);
});

test('strict headless retries keep the prepared verifier out of the builder role', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const calls: string[] = [];
  const report = await runMission({
    repoRoot, cacheRoot, jobs: missionJobs, maxFixRounds: 1, requireDistinctVerifier: true,
    routing: { ...routing, escalation: { afterFailures: 1, target: 'reviewer' } },
    gateVerifier: async () => passingMissionVerification(),
    executor: async ({ command, stdin, cwd }) => {
      const building = stdin?.startsWith('Implement job');
      calls.push(`${command} ${building ? 'build' : 'review'}`);
      if (command === 'codex') return { exitCode: 1, stdout: '', stderr: 'Build failed' };
      if (building) await writeFile(join(cwd, 'tracked.txt'), 'reviewer built the change\n');
      return { exitCode: 0, stdout: JSON.stringify({ verdict: 'approve', summary: 'Approved' }), stderr: '' };
    },
  });
  const [outcome] = report.jobs;
  assert.ok(outcome);
  assert.equal(outcome.verdict, 'escalate');
  assert.equal(outcome.finalized, true);
  assert.equal(outcome.headSha, undefined);
  assert.deepEqual(calls, ['codex build', 'codex build']);
});

function recordingMissionExecutor(onBuild: (jobId: string) => Promise<void>) {
  const events: string[] = [];
  const executor = async ({ stdin }: { readonly stdin?: string }) => {
    const [, stage, jobId = ''] = /^(Implement|Independently review) job (\S+)/.exec(stdin ?? '') ?? [];
    if (stage === 'Implement') {
      events.push(`build ${jobId}`);
      await onBuild(jobId);
      return { exitCode: 0, stdout: '', stderr: '' };
    }
    events.push(`review ${jobId}`);
    return { exitCode: 0, stdout: JSON.stringify({ verdict: 'approve', summary: jobId }), stderr: '' };
  };
  return { events, executor };
}

const orderedJobs = ['first', 'second', 'third'].map((id) => ({ id, role: 'implement' }));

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

test('runs headless jobs one at a time by default', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const { events, executor } = recordingMissionExecutor(() => new Promise((resolve) => { setTimeout(resolve, 50); }));
  const report = await runMission({
    repoRoot, cacheRoot, routing, jobs: orderedJobs, executor, gateVerifier: async () => passingMissionVerification(),
  });
  assert.equal(report.status, 'pass', JSON.stringify(report.jobs));
  assert.deepEqual(events, ['build first', 'review first', 'build second', 'review second', 'build third', 'review third']);
});

test('rejects invalid mission parallelism before creating worktrees', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  for (const parallel of [0, -1, 1.5, Number.NaN]) {
    await assert.rejects(runMission({ repoRoot, cacheRoot, routing, jobs: orderedJobs, parallel }),
      { message: 'Mission parallelism must be a positive integer' });
  }
  await assert.rejects(realpath(cacheRoot), { code: 'ENOENT' });
  assert.equal(await execGit(repoRoot, ['branch', '--list', 'svega/mission/*']), '');
});

test('runs required Policy Pack workflows directly from a persisted native plan', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const policy = mergePolicyPacks([], { overlay: { workflows: [
    { id: 'ready', stage: 'pre-pr', command: 'check readiness', required: true, repoMatch: 'repo' },
    { id: 'wrong-repo', stage: 'pre-pr', command: 'wrong command', required: true, repoMatch: 'elsewhere' },
  ] } });
  const { runId, jobs: [job] } = await prepareMission({ repoRoot, cacheRoot, routing, jobs: missionJobs, policy, executionMode: 'harness-native' });
  assert.ok(job);
  const commands: string[] = [];
  const gate = await runMissionGate({
    runId, cacheRoot, jobId: job.jobId, trustStatus: 'trusted',
    gateVerifier: async () => passingMissionVerification(),
    executor: async ({ args }) => {
      commands.push(args.at(-1) ?? '');
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  });
  assert.deepEqual(commands, ['check readiness']);
  assert.equal(gate.status, 'pass');
});

test('refuses to create cache files inside a linked checkout of the target repository', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const linkedCheckout = join(cacheRoot, 'checkout');
  await execGit(repoRoot, ['worktree', 'add', '-b', 'linked', linkedCheckout, 'HEAD']);
  const options = { repoRoot, cacheRoot: join(linkedCheckout, 'cache'), routing, jobs: missionJobs };
  const outcomes = await Promise.allSettled([prepareMission(options), dispatchAgentJobs({
    ...options, executor: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
  })]);
  assert.deepEqual(outcomes.map(({ status }) => status), ['rejected', 'rejected']);
  assert.equal(await execGit(linkedCheckout, ['status', '--porcelain']), '');
  await assert.rejects(realpath(options.cacheRoot), { code: 'ENOENT' });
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
  const jobs = Array.from({ length: 12 }, (_, index) => ({ id: `native-${index}`, role: 'implement' }));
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

test('mission prepare attaches to an external orchestrator worktree without creating or removing it', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const root = dirname(repoRoot);
  const externalWorktree = join(root, 'orca-worktree');
  await execGit(repoRoot, ['worktree', 'add', '-b', 'feat/external-worker', externalWorktree, 'HEAD']);
  t.after(async () => {
    await execGit(repoRoot, ['worktree', 'remove', '--force', '--', externalWorktree]).catch(() => undefined);
    await execGit(repoRoot, ['branch', '-D', '--', 'feat/external-worker']).catch(() => undefined);
  });

  const prepared = await prepareMission({
    repoRoot, cacheRoot, routing, executionMode: 'orchestrator-native', keepBranches: 'none',
    jobs: [{ id: 'ext-1', role: 'implement', prompt: 'Add feature', worktree: externalWorktree }],
  });
  const [job] = prepared.jobs;
  assert.ok(job);
  assert.equal(job.worktreeOwnership, 'external');
  assert.equal(job.branchName, 'feat/external-worker');
  assert.equal(job.worktreePath, await realpath(externalWorktree));
  await assert.rejects(readdir(join(cacheRoot, 'worktrees', 'mission', prepared.runId)), { code: 'ENOENT' });

  await writeFile(join(externalWorktree, 'feature.txt'), 'implemented\n');
  const gate = await runMissionGate({
    runId: prepared.runId, jobId: job.jobId, cacheRoot,
    gateVerifier: async () => passingMissionVerification('clean'),
  });
  assert.equal(gate.status, 'pass');

  const outcome = await finalizeMissionJob({
    runId: prepared.runId, jobId: job.jobId, cacheRoot,
    ownerId: 'opencode', verifierId: 'claude', verdict: 'approve', summary: 'Verified externally',
  });
  assert.equal(outcome.branchRetained, true);
  assert.equal(outcome.branchName, 'feat/external-worker');
  assert.ok(outcome.commitSha);
  assert.equal(await readFile(join(externalWorktree, 'feature.txt'), 'utf8'), 'implemented\n');
  assert.match(await execGit(repoRoot, ['branch', '--list', 'feat/external-worker']), /feat\/external-worker/);

  const rejectedRun = await prepareMission({
    repoRoot, cacheRoot, routing, executionMode: 'orchestrator-native', keepBranches: 'none',
    jobs: [{ id: 'ext-2', role: 'implement', prompt: 'Reject check', worktree: externalWorktree }],
  });
  const rejected = await finalizeMissionJob({
    runId: rejectedRun.runId, jobId: 'ext-2', cacheRoot,
    verdict: 'reject', summary: 'Needs rework',
  });
  assert.equal(rejected.branchRetained, true);
  assert.equal(await readFile(join(externalWorktree, 'feature.txt'), 'utf8'), 'implemented\n');

  await assert.rejects(prepareMission({
    repoRoot, cacheRoot, routing, executionMode: 'headless',
    jobs: [{ id: 'bad-headless', role: 'implement', worktree: externalWorktree }],
  }), /headless/i);

  const otherRepo = join(root, 'other-repo');
  await mkdir(otherRepo);
  await execGit(otherRepo, ['init', '-q', '-b', 'main']);
  await writeFile(join(otherRepo, 'a.txt'), 'a\n');
  await execGit(otherRepo, ['add', '.']);
  await execGit(otherRepo, ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-q', '-m', 'init']);
  await assert.rejects(prepareMission({
    repoRoot, cacheRoot, routing, executionMode: 'orchestrator-native',
    jobs: [{ id: 'wrong-repo', role: 'implement', worktree: otherRepo }],
  }), /different repository/i);
});

test('prepareMission injects worker contract, discipline or pstack path, and live entry-point verifier prompt', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const skillRoot = join(cacheRoot, 'skills-svega');
  const pstackSkill = join(cacheRoot, 'poteto-mode', 'SKILL.md');
  const withPstack = await prepareMission({
    repoRoot, cacheRoot, routing, skillRoot,
    pstackState: { detected: true, enabled: true, mode: 'auto', source: 'default', skillPath: pstackSkill },
    jobs: [{ id: 'p-on', role: 'implement', prompt: 'Fix bug' }],
  });
  const [onJob] = withPstack.jobs;
  assert.ok(onJob !== undefined);
  assert.ok(onJob.builderPrompt.startsWith(`Read ${join(skillRoot, 'worker.md')} before anything else. You are the builder.`));
  assert.ok(onJob.builderPrompt.includes(`pstack is enabled. Read ${pstackSkill} and follow it for how to work.`));
  assert.ok(onJob.verifierPrompt.startsWith(`Read ${join(skillRoot, 'worker.md')} before anything else. You are the verifier.`));
  assert.ok(onJob.verifierPrompt.includes('Exercise the change through its real entry point'));
  assert.ok(onJob.verifierPrompt.includes('command, expected, observed'));

  const withoutPstack = await prepareMission({
    repoRoot, cacheRoot, routing, skillRoot,
    pstackState: { detected: false, enabled: false, mode: 'off', source: 'global' },
    jobs: [{ id: 'p-off', role: 'implement', prompt: 'Fix bug' }],
  });
  const [offJob] = withoutPstack.jobs;
  assert.ok(offJob !== undefined);
  assert.ok(offJob.builderPrompt.includes(`pstack is disabled. Read ${join(skillRoot, 'discipline.md')} and follow it for how to work.`));
});
