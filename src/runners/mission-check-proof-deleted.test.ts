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
const staticCheck = [{ tool: 'custom', mode: 'diff-files', status: 'pass', durationMs: 1,
  evidence: 'static', findings: [], blocking: [], suppressedBaselineCount: 0, command: 'policy docs', execution: 'success' }] as const;

let sharedDirectory = '';
let sharedCacheRoot = '';
let sharedRunId = '';
let sharedJob: PreparedMissionJob | undefined;

before(async () => {
  sharedDirectory = await mkdtemp(join(await realpath(tmpdir()), 'svega-check-proof-del-'));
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

async function gate(options: {
  readonly file?: string;
  readonly results?: GateReport['checks'];
  readonly remove?: boolean;
} = {}) {
  assert.ok(sharedJob);
  const job = sharedJob;
  await mkdir(join(job.worktreePath, 'src'), { recursive: true });
  await Promise.all([
    writeFile(join(job.worktreePath, 'src/change.ts'), 'base\n'),
    writeFile(join(job.worktreePath, 'README.md'), 'base\n'),
  ]);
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
    gateVerifier: async () => ({ passed: true, ...(options.results === undefined ? {} : { checks: options.results }) }),
  }));
}

test('requires evidence for a deleted source file and accepts static checks for a deleted README', async () => {
  const source = await gate({ remove: true, results: staticCheck });
  assert.equal(source.status, 'fail');
  assert.deepEqual(source.diff.changedFiles, ['src/change.ts']);

  const docs = await gate({ file: 'README.md', remove: true, results: staticCheck });
  assert.equal(docs.status, 'pass');
  assert.deepEqual(docs.diff.changedFiles, ['README.md']);
});
