import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import test, { after, before } from 'node:test';
import { initCommittedGitRepo } from '../cli-test-runner.test.fixture.js';
import type { AgentRoutingConfig } from '../core/agent-router.js';
import { withAmbientEnv } from '../core/signing-env.js';
import type { GateReport } from '../types.js';
import { prepareMission, runMissionGate, type PreparedMissionJob } from './mission.js';

const isolatedGitEnv: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_ATTR_NOSYSTEM: '1',
};

const routing: AgentRoutingConfig = {
  version: 1,
  targets: [{ id: 'builder', harness: 'codex' }, { id: 'reviewer', harness: 'claude' }],
  strategy: { kind: 'by-role', roles: { implement: 'builder', review: 'reviewer' }, fallback: 'builder' },
};
const exercise = [{ tool: 'node-test', mode: 'diff-files', status: 'pass', durationMs: 1,
  findings: [], blocking: [], suppressedBaselineCount: 0, command: 'node --test', execution: 'success' }] as const;
const staticCheck = [{ tool: 'custom', mode: 'diff-files', status: 'pass', durationMs: 1,
  evidence: 'static', findings: [], blocking: [], suppressedBaselineCount: 0, command: 'policy docs', execution: 'success' }] as const;

let sharedDirectory = '';
let sharedCacheRoot = '';
let sharedRunId = '';
let sharedJob: PreparedMissionJob | undefined;

before(async () => {
  sharedDirectory = await mkdtemp(join(await realpath(tmpdir()), 'svega-check-proof-'));
  const repoRoot = join(sharedDirectory, 'repo');
  sharedCacheRoot = join(sharedDirectory, 'cache');
  mkdirSync(repoRoot, { recursive: true });
  initCommittedGitRepo(repoRoot, { 'src/change.ts': 'base\n', 'README.md': 'base\n' }, 'Base');
  const run = await withAmbientEnv(isolatedGitEnv, () => prepareMission({
    repoRoot,
    cacheRoot: sharedCacheRoot,
    routing,
    jobs: [{ id: 'work', role: 'implement' }],
  }));
  sharedRunId = run.runId;
  sharedJob = run.jobs[0];
});

after(async () => {
  if (sharedDirectory) await rm(sharedDirectory, { recursive: true, force: true });
});

async function resetJobWorktree(): Promise<PreparedMissionJob> {
  assert.ok(sharedJob);
  await mkdir(join(sharedJob.worktreePath, 'src'), { recursive: true });
  await Promise.all([
    writeFile(join(sharedJob.worktreePath, 'src/change.ts'), 'base\n'),
    writeFile(join(sharedJob.worktreePath, 'README.md'), 'base\n'),
  ]);
  return sharedJob;
}

async function gate(options: {
  readonly file?: string;
  readonly results?: GateReport['checks'];
  readonly passed?: boolean;
  readonly remove?: boolean;
} = {}) {
  const job = await resetJobWorktree();
  const file = options.file ?? 'src/change.ts';
  if (options.remove) await rm(join(job.worktreePath, file));
  else {
    await mkdir(dirname(join(job.worktreePath, file)), { recursive: true });
    await writeFile(join(job.worktreePath, file), 'changed\n');
  }
  return withAmbientEnv(isolatedGitEnv, () => runMissionGate({
    cacheRoot: sharedCacheRoot,
    runId: sharedRunId,
    jobId: job.jobId,
    gateVerifier: async () => ({ passed: options.passed ?? true, ...(options.results === undefined ? {} : { checks: options.results }) }),
  }));
}

test('requires an exercising check for a successful check-only code mission', async () => {
  const outcome = await gate({ results: staticCheck });
  assert.equal(outcome.status, 'fail');
  assert.equal(outcome.checks[0]?.status, 'fail');
  assert.match(outcome.checks[0]?.summary ?? '', /exercise|test/i);
  assert.deepEqual(outcome.checks[0]?.results, staticCheck);
});

test('accepts a successful exercising check for code changes', async () => {
  const outcome = await gate({ results: exercise });
  assert.equal(outcome.status, 'pass');
});

test('accepts a successful static check for documentation only changes', async () => {
  const outcome = await gate({ file: 'README.md', results: staticCheck });
  assert.equal(outcome.status, 'pass');
});

test('requires exercising evidence for mixed documentation and code changes', async () => {
  const job = await resetJobWorktree();
  await writeFile(join(job.worktreePath, 'README.md'), 'docs\n');
  await writeFile(join(job.worktreePath, 'src/change.ts'), 'changed\n');
  const outcome = await withAmbientEnv(isolatedGitEnv, () => runMissionGate({
    cacheRoot: sharedCacheRoot,
    runId: sharedRunId,
    jobId: job.jobId,
    gateVerifier: async () => ({ passed: true, checks: staticCheck }),
  }));
  assert.equal(outcome.status, 'fail');
  assert.deepEqual(outcome.diff.changedFiles, ['README.md', 'src/change.ts']);
});
