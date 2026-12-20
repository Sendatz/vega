import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import type { AgentRoutingConfig } from '../core/agent-router.js';
import { tryCommitAllLooseSync } from '../core/git.js';
import { mergePolicyPacks } from '../core/policy-pack.js';
import { withAmbientEnv } from '../core/signing-env.js';
import type { TestRunResult } from '../types.js';
import { prepareMission, runMissionGate } from './mission.js';

export function initMinimalBaseRepo(repoRoot: string): void {
  const dotGit = join(repoRoot, '.git');
  for (const sub of ['objects/info', 'objects/pack', 'refs/heads', 'refs/tags']) {
    mkdirSync(join(dotGit, sub), { recursive: true });
  }
  writeFileSync(join(dotGit, 'HEAD'), 'ref: refs/heads/main\n');
  const darwinLines = process.platform === 'darwin' ? '\tignorecase = true\n\tprecomposeunicode = true\n' : '';
  writeFileSync(
    join(dotGit, 'config'),
    `[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n${darwinLines}[user]\n\tname = Test User\n\temail = test@example.com\n`,
  );
  writeFileSync(join(repoRoot, 'tracked.txt'), 'base\n');
  const sha = tryCommitAllLooseSync(repoRoot, { message: 'Base' });
  assert.ok(sha);
}

export const routing: AgentRoutingConfig = {
  version: 1,
  targets: [{ id: 'builder', harness: 'codex' }, { id: 'reviewer', harness: 'claude' }],
  strategy: { kind: 'by-role', roles: { implement: 'builder', review: 'reviewer' }, fallback: 'builder' },
};
export const tap = 'TAP version 13\n# Subtest: adds\nok 1 - adds\n  ---\n  duration_ms: 0.3\n  ...\n1..1\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 3\n';
export const execution = { status: 'success' as const, format: 'tap' as const, total: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0 };

export const isolatedGitEnv: NodeJS.ProcessEnv = {
  ...process.env,
  PATH: `${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_ATTR_NOSYSTEM: '1',
};

export interface PreparedGateContext {
  readonly cacheRoot: string;
  readonly runId: string;
  readonly job: { readonly jobId: string };
}

export type Result = Pick<TestRunResult, 'exitCode' | 'stdout' | 'stderr'> | TestRunResult;

export function structured(overrides: Partial<TestRunResult> = {}): TestRunResult {
  return { tool: 'node-test', mode: 'unit', status: 'pass', execution, exitCode: 0, durationMs: 1,
    command: 'node --test', stdout: tap, stderr: '', ...overrides };
}

export function invalidReportCases(): readonly [string, Result][] {
  const skipped = tap.replace('ok 1 - adds', 'ok 1 - adds # SKIP').replace('# pass 1', '# pass 0').replace('# skipped 0', '# skipped 1');
  const failedTap = tap.replace('ok 1 - adds', 'not ok 1 - adds').replace('# pass 1', '# pass 0').replace('# fail 0', '# fail 1');
  const report = (patch: Partial<TestRunResult> = {}) => JSON.stringify(structured(patch));
  return [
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
}

export async function createSingleModeContext(mode: 'explicit' | 'implicit') {
  const directory = await mkdtemp(join(await realpath(tmpdir()), `svega-test-proof-${mode}-`));
  const repoRoot = join(directory, 'repo');
  const cacheRoot = join(directory, 'cache');
  initMinimalBaseRepo(repoRoot);
  const run = await withAmbientEnv(isolatedGitEnv, () => prepareMission({
    repoRoot, cacheRoot, routing, jobs: [{ id: 'work', role: 'implement' }],
    ...(mode === 'explicit' ? { testMode: 'unit' as const }
      : { policy: mergePolicyPacks([], { overlay: { tests: { unit: { command: 'node --test' } } } }) }),
  }));
  assert.ok(run.jobs[0]);
  return {
    ctx: { cacheRoot, runId: run.runId, job: run.jobs[0] } satisfies PreparedGateContext,
    cleanup: () => rm(directory, { recursive: true, force: true }),
  };
}

export async function createDualModeContext() {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'svega-test-proof-dual-'));
  const repoRoot = join(directory, 'repo');
  const cacheRoot = join(directory, 'cache');
  initMinimalBaseRepo(repoRoot);
  const explicitRun = await withAmbientEnv(isolatedGitEnv, () => prepareMission({
    repoRoot, cacheRoot, routing, jobs: [{ id: 'work', role: 'implement' }], testMode: 'unit',
  }));
  const implicitRun = await withAmbientEnv(isolatedGitEnv, () => prepareMission({
    repoRoot, cacheRoot, routing, jobs: [{ id: 'work', role: 'implement' }],
    policy: mergePolicyPacks([], { overlay: { tests: { unit: { command: 'node --test' } } } }),
  }));
  assert.ok(explicitRun.jobs[0] && implicitRun.jobs[0]);
  return {
    explicitCtx: { cacheRoot, runId: explicitRun.runId, job: explicitRun.jobs[0] } satisfies PreparedGateContext,
    implicitCtx: { cacheRoot, runId: implicitRun.runId, job: implicitRun.jobs[0] } satisfies PreparedGateContext,
    cleanup: () => rm(directory, { recursive: true, force: true }),
  };
}

export async function gateWithPrepared(
  ctx: PreparedGateContext,
  result: Result,
  route: 'callback' | 'executor' = 'callback',
) {
  const invocations: string[] = [];
  const outcome = await withAmbientEnv(isolatedGitEnv, () => runMissionGate({
    cacheRoot: ctx.cacheRoot, runId: ctx.runId, jobId: ctx.job.jobId, gateVerifier: async () => ({ passed: true }),
    ...(route === 'callback' ? {
      runTestMode: async () => { invocations.push('callback'); return result; },
    } : {
      executor: async ({ args }) => {
        invocations.push(args.join(' '));
        return 'mode' in result ? { exitCode: result.exitCode, stdout: JSON.stringify(result), stderr: '' } : result;
      },
    }),
  }));
  return { outcome, invocations };
}
