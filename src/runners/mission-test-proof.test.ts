import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { initCommittedGitRepo } from '../cli-test-runner.test.fixture.js';
import type { AgentRoutingConfig } from '../core/agent-router.js';
import { mergePolicyPacks } from '../core/policy-pack.js';
import type { TestRunResult } from '../types.js';
import { prepareMission, runMission, runMissionGate } from './mission.js';

const routing: AgentRoutingConfig = {
  version: 1,
  targets: [{ id: 'builder', harness: 'codex' }, { id: 'reviewer', harness: 'claude' }],
  strategy: { kind: 'by-role', roles: { implement: 'builder', review: 'reviewer' }, fallback: 'builder' },
};
const tap = 'TAP version 13\n# Subtest: adds\nok 1 - adds\n  ---\n  duration_ms: 0.3\n  ...\n1..1\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 3\n';
const execution = { status: 'success' as const, format: 'tap' as const, total: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0 };

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'svega-test-proof-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const repoRoot = join(directory, 'repo');
  const cacheRoot = join(directory, 'cache');
  initCommittedGitRepo(repoRoot, { 'tracked.txt': 'base\n' }, 'Base');
  return { repoRoot, cacheRoot };
}

interface PreparedGateContext {
  readonly cacheRoot: string;
  readonly runId: string;
  readonly job: { readonly jobId: string };
}

async function prepared(t: TestContext, mode: 'explicit' | 'implicit' = 'explicit'): Promise<PreparedGateContext> {
  const { repoRoot, cacheRoot } = await fixture(t);
  const run = await prepareMission({ repoRoot, cacheRoot, routing, jobs: [{ id: 'work', role: 'implement' }],
    ...(mode === 'explicit' ? { testMode: 'unit' }
      : { policy: mergePolicyPacks([], { overlay: { tests: { unit: { command: 'node --test' } } } }) }) });
  const job = run.jobs[0];
  assert.ok(job);
  return { cacheRoot, runId: run.runId, job };
}

function structured(overrides: Partial<TestRunResult> = {}): TestRunResult {
  return { tool: 'node-test', mode: 'unit', status: 'pass', execution, exitCode: 0, durationMs: 1,
    command: 'node --test', stdout: tap, stderr: '', ...overrides };
}

type Result = Pick<TestRunResult, 'exitCode' | 'stdout' | 'stderr'> | TestRunResult;

async function gateWithPrepared(
  ctx: PreparedGateContext,
  result: Result,
  route: 'callback' | 'executor' = 'callback',
) {
  const invocations: string[] = [];
  const outcome = await runMissionGate({
    cacheRoot: ctx.cacheRoot, runId: ctx.runId, jobId: ctx.job.jobId, gateVerifier: async () => ({ passed: true }),
    ...(route === 'callback' ? {
      runTestMode: async () => { invocations.push('callback'); return result; },
    } : {
      executor: async ({ args }) => {
        invocations.push(args.join(' '));
        return 'mode' in result ? { exitCode: result.exitCode, stdout: JSON.stringify(result), stderr: '' } : result;
      },
    }),
  });
  return { outcome, invocations };
}

async function gate(t: TestContext, result: Result, route: 'callback' | 'executor' = 'callback', mode: 'explicit' | 'implicit' = 'explicit') {
  const ctx = await prepared(t, mode);
  return gateWithPrepared(ctx, result, route);
}

test('requires executed TAP evidence from callback and executor in both unit mode routes', async (t) => {
  for (const mode of ['explicit', 'implicit'] as const) {
    const ctx = await prepared(t, mode);
    for (const route of ['callback', 'executor'] as const) {
      const { outcome } = await gateWithPrepared(ctx, { exitCode: 0, stdout: tap, stderr: '' }, route);
      assert.equal(outcome.status, 'pass', `${mode} ${route}`);
      assert.equal(outcome.checks.find(({ id }) => id === 'test')?.status, 'pass');
    }
  }
});

test('keeps mission gate identity fields when a structured callback returns extra fields', async (t) => {
  const value = Object.assign(structured(), { id: 'forged', rogue: 'ignored' });
  const { outcome } = await gate(t, value);
  const check = outcome.checks.find(({ id }) => id === 'test');
  assert.equal(check?.id, 'test');
  assert.equal(check?.status, 'pass');
  assert.equal(Object.hasOwn(check ?? {}, 'rogue'), false);
  assert.equal(Object.hasOwn(check ?? {}, 'tool'), false);
});

test('accepts finite fractional durations and rejects malformed structured durations', async (t) => {
  const ctx = await prepared(t);
  const positive = await gateWithPrepared(ctx, structured({ durationMs: 0.25 }));
  assert.equal(positive.outcome.status, 'pass');

  const invalid = [Number.NaN, Number.POSITIVE_INFINITY, -1, '1', null];
  for (const durationMs of invalid) {
    const result = { ...structured(), durationMs } as unknown as TestRunResult;
    const { outcome } = await gateWithPrepared(ctx, result);
    assert.equal(outcome.status, 'fail', String(durationMs));
  }
});

test('explains incomplete structured metadata without claiming execution succeeded', async (t) => {
  const { execution: ignored, ...result } = structured();
  assert.deepEqual(ignored, execution);
  const { outcome } = await gate(t, result);
  assert.match(outcome.checks.find(({ id }) => id === 'test')?.summary ?? '', /incomplete|missing|invalid/i);
});

test('rejects empty, text-only, skipped, wrong-mode, wrong-status, inflated, missing, duplicate and nonzero reports', async (t) => {
  const skipped = tap.replace('ok 1 - adds', 'ok 1 - adds # SKIP').replace('# pass 1', '# pass 0').replace('# skipped 0', '# skipped 1');
  const failedTap = tap.replace('ok 1 - adds', 'not ok 1 - adds').replace('# pass 1', '# pass 0').replace('# fail 0', '# fail 1');
  const report = (patch: Partial<TestRunResult> = {}) => JSON.stringify(structured(patch));
  const cases: readonly [string, Result][] = [
    ['empty', { exitCode: 0, stdout: '', stderr: '' }],
    ['text-only', { exitCode: 0, stdout: 'ok\n', stderr: '' }],
    ['malformed', { exitCode: 0, stdout: '{"mode":', stderr: '' }],
    ['skipped', { exitCode: 0, stdout: skipped, stderr: '' }],
    ['contradictory', { exitCode: 0, stdout: report({ stdout: failedTap }), stderr: '' }],
    ['wrong-mode', { exitCode: 0, stdout: report({ mode: 'integration' }), stderr: '' }],
    ['wrong-status', { exitCode: 0, stdout: report({ status: 'fail' }), stderr: '' }],
    ['inflated-counts', { exitCode: 0, stdout: report({ execution: { ...execution, total: 2, passed: 2 } }), stderr: '' }],
    ['missing-execution', { exitCode: 0, stdout: JSON.stringify({ ...structured(), execution: undefined }), stderr: '' }],
    ['duplicate', { exitCode: 0, stdout: report(), stderr: report() }],
    ['nonzero-envelope', { exitCode: 0, stdout: report({ exitCode: 2 }), stderr: '' }],
    ['nonzero-outer', { exitCode: 2, stdout: tap, stderr: 'unit test failed' }],
  ];
  for (const route of ['callback', 'executor'] as const) {
    const ctx = await prepared(t, route === 'callback' ? 'explicit' : 'implicit');
    for (const [name, result] of cases) {
      const { outcome } = await gateWithPrepared(ctx, result, route);
      assert.equal(outcome.status, 'fail', `${route} ${name}`);
      assert.equal(outcome.checks.find(({ id }) => id === 'test')?.status, 'fail', `${route} ${name}`);
    }
  }
});

test('requires complete successful callback execution evidence matching fresh TAP counts', async (t) => {
  const ctx = await prepared(t);
  const { execution: ignored, ...withoutExecution } = structured();
  assert.deepEqual(ignored, execution);
  const cases: readonly [string, TestRunResult][] = [
    ['absent', withoutExecution],
    ['not-run', structured({ execution: { status: 'not-run' } })],
    ['missing-count', structured({ execution: { status: 'success' } })],
    ['inflated-count', structured({ execution: { ...execution, total: 2 } })],
    ['fail-status', structured({ status: 'fail' })],
    ['wrong-mode', structured({ mode: 'integration' })],
    ['nonzero', structured({ exitCode: 1 })],
  ];
  for (const [name, result] of cases) {
    const { outcome } = await gateWithPrepared(ctx, result);
    assert.equal(outcome.status, 'fail', name);
  }
});

test('uses the executor once for an unset optional callback and preserves required-mode failures', async (t) => {
  const optional = await prepared(t);
  let optionalCalls = 0;
  const optionalOutcome = await runMissionGate({
    cacheRoot: optional.cacheRoot, runId: optional.runId, jobId: optional.job.jobId,
    gateVerifier: async () => ({ passed: true }), runTestMode: async () => undefined,
    executor: async ({ args }) => { optionalCalls += 1; assert.deepEqual(args.slice(-3), ['test', '--mode', 'unit']); return { exitCode: 0, stdout: tap, stderr: '' }; },
  });
  assert.equal(optionalCalls, 1);
  assert.equal(optionalOutcome.status, 'pass');

  const required = await prepared(t, 'implicit');
  let requiredCalls = 0;
  const requiredOutcome = await runMissionGate({
    cacheRoot: required.cacheRoot, runId: required.runId, jobId: required.job.jobId,
    gateVerifier: async () => ({ passed: true }), runTestMode: async () => undefined,
    executor: async () => { requiredCalls += 1; return { exitCode: 0, stdout: tap, stderr: '' }; },
  });
  assert.equal(requiredCalls, 0);
  assert.equal(requiredOutcome.status, 'fail');
});

test('retains nonzero test diagnostics for retry feedback', async (t) => {
  const { outcome } = await gate(t, { exitCode: 1, stdout: '', stderr: 'unit test: expected 3 retries' }, 'callback');
  const check = outcome.checks.find(({ id }) => id === 'test');
  assert.equal(outcome.status, 'fail');
  assert.equal(check?.stderr, 'unit test: expected 3 retries');
});

test('blocks a skipped parent from launching its child while a sibling still completes', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const policy = mergePolicyPacks([], { overlay: { tests: { unit: { command: 'node --test' } } } });
  const started: string[] = [];
  const reviews: string[] = [];
  const workspaces = new Map<string, string>();
  const jobs = ['parent', 'child', 'sibling'];
  const outcome = await runMission({
    repoRoot, cacheRoot, routing, policy, maxFixRounds: 0, parallel: 2,
    jobs: jobs.map((id) => ({ id, role: 'implement', prompt: `Work on job ${id}.` })),
    jobPaths: Object.fromEntries(jobs.map((id) => [id, [`${id}.js`]])), jobDependencies: { child: ['parent'] },
    gateVerifier: async () => ({ passed: true }),
    runTestMode: async (cwd) => ({ exitCode: 0, stdout: workspaces.get(cwd) === 'parent' ? '' : tap, stderr: '' }),
    executor: async ({ command, cwd, stdin }) => {
      if (command === 'codex') {
        const id = jobs.find((value) => (stdin ?? '').includes(`Work on job ${value}.`));
        assert.ok(id);
        started.push(id);
        workspaces.set(cwd, id);
        await writeFile(join(cwd, `${id}.js`), `${id}\n`);
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      reviews.push(workspaces.get(cwd) ?? 'unknown');
      return { exitCode: 0, stdout: JSON.stringify({ verdict: 'approve', summary: 'Reviewed' }), stderr: '' };
    },
  });
  assert.deepEqual(started.sort(), ['parent', 'sibling']);
  assert.deepEqual(reviews, ['sibling']);
  assert.deepEqual(outcome.jobs.map(({ jobId, verdict }) => [jobId, verdict]), [
    ['parent', 'escalate'], ['child', 'escalate'], ['sibling', 'approve'],
  ]);
  assert.equal(await readFile(join(repoRoot, 'tracked.txt'), 'utf8'), 'base\n');
});
