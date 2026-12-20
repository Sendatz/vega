import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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
  sharedDirectory = await mkdtemp(join(await realpath(tmpdir()), 'svega-check-proof-res-'));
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

test('rejects a passing check without results and preserves an actual failed check', async () => {
  const missing = await gate();
  assert.equal(missing.status, 'fail');
  assert.equal(missing.checks[0]?.status, 'fail');

  const { evidence, ...unknownCheck } = staticCheck[0];
  assert.equal(evidence, 'static');
  const unclassified = [unknownCheck];
  const unknown = await gate({ results: unclassified });
  assert.equal(unknown.checks[0]?.status, 'fail');

  const skipped = [{ ...exercise[0], status: 'skip' as const }];
  const allSkipped = await gate({ results: skipped });
  assert.equal(allSkipped.checks[0]?.status, 'fail');

  const job = await resetJobWorktree();
  await writeFile(join(job.worktreePath, 'src/change.ts'), 'changed\n');
  const silent = await withAmbientEnv(isolatedGitEnv, () => runMissionGate({
    cacheRoot: sharedCacheRoot,
    runId: sharedRunId,
    jobId: job.jobId,
    executor: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
  }));
  assert.equal(silent.checks[0]?.status, 'fail');

  const failed = await gate({ passed: false, results: staticCheck });
  assert.equal(failed.status, 'fail');
  assert.equal(failed.checks[0]?.status, 'fail');
  assert.equal(failed.checks[0]?.summary, undefined);
  assert.deepEqual(failed.checks[0]?.results, staticCheck);
});
