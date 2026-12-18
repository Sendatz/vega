import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { initCommittedGitRepo } from '../cli-test-runner.test.fixture.js';
import type { AgentRoutingConfig } from '../core/agent-router.js';
import type { GateReport } from '../types.js';
import { prepareMission, runMissionGate } from './mission.js';

const routing: AgentRoutingConfig = {
  version: 1,
  targets: [{ id: 'builder', harness: 'codex' }, { id: 'reviewer', harness: 'claude' }],
  strategy: { kind: 'by-role', roles: { implement: 'builder', review: 'reviewer' }, fallback: 'builder' },
};
const exercise = [{ tool: 'node-test', mode: 'diff-files', status: 'pass', durationMs: 1,
  findings: [], blocking: [], suppressedBaselineCount: 0, command: 'node --test', execution: 'success' }] as const;
const staticCheck = [{ tool: 'custom', mode: 'diff-files', status: 'pass', durationMs: 1,
  evidence: 'static', findings: [], blocking: [], suppressedBaselineCount: 0, command: 'policy docs', execution: 'success' }] as const;

async function fixture(t: TestContext, file = 'src/change.ts') {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'svega-check-proof-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const repoRoot = join(directory, 'repo');
  const cacheRoot = join(directory, 'cache');
  mkdirSync(repoRoot, { recursive: true });
  initCommittedGitRepo(repoRoot, { [file]: 'base\n' }, 'Base');
  const run = await prepareMission({ repoRoot, cacheRoot, routing, jobs: [{ id: 'work', role: 'implement' }] });
  const job = run.jobs[0];
  assert.ok(job);
  return { cacheRoot, runId: run.runId, job, file };
}

async function gate(t: TestContext, options: {
  readonly file?: string;
  readonly results?: GateReport['checks'];
  readonly passed?: boolean;
  readonly remove?: boolean;
} = {}) {
  const { cacheRoot, runId, job, file } = await fixture(t, options.file);
  if (options.remove) await rm(join(job.worktreePath, file));
  else {
    await mkdir(dirname(join(job.worktreePath, file)), { recursive: true });
    await writeFile(join(job.worktreePath, file), 'changed\n');
  }
  return runMissionGate({ cacheRoot, runId, jobId: job.jobId,
    gateVerifier: async () => ({ passed: options.passed ?? true, ...(options.results === undefined ? {} : { checks: options.results }) }),
  });
}

test('requires an exercising check for a successful check-only code mission', async (t) => {
  const outcome = await gate(t, { results: staticCheck });
  assert.equal(outcome.status, 'fail');
  assert.equal(outcome.checks[0]?.status, 'fail');
  assert.match(outcome.checks[0]?.summary ?? '', /exercise|test/i);
  assert.deepEqual(outcome.checks[0]?.results, staticCheck);
});

test('accepts a successful exercising check for code changes', async (t) => {
  const outcome = await gate(t, { results: exercise });
  assert.equal(outcome.status, 'pass');
});

test('accepts a successful static check for documentation only changes', async (t) => {
  const outcome = await gate(t, { file: 'README.md', results: staticCheck });
  assert.equal(outcome.status, 'pass');
});

test('requires exercising evidence for mixed documentation and code changes', async (t) => {
  const prepared = await fixture(t);
  await writeFile(join(prepared.job.worktreePath, 'README.md'), 'docs\n');
  await writeFile(join(prepared.job.worktreePath, prepared.file), 'changed\n');
  const outcome = await runMissionGate({ cacheRoot: prepared.cacheRoot, runId: prepared.runId, jobId: prepared.job.jobId,
    gateVerifier: async () => ({ passed: true, checks: staticCheck }),
  });
  assert.equal(outcome.status, 'fail');
  assert.deepEqual(outcome.diff.changedFiles, ['README.md', 'src/change.ts']);
});

test('requires evidence for a deleted source file and accepts static checks for a deleted README', async (t) => {
  const source = await gate(t, { remove: true, results: staticCheck });
  assert.equal(source.status, 'fail');
  assert.deepEqual(source.diff.changedFiles, ['src/change.ts']);

  const docs = await gate(t, { file: 'README.md', remove: true, results: staticCheck });
  assert.equal(docs.status, 'pass');
  assert.deepEqual(docs.diff.changedFiles, ['README.md']);
});

test('rejects a passing check without results and preserves an actual failed check', async (t) => {
  const missing = await gate(t);
  assert.equal(missing.status, 'fail');
  assert.equal(missing.checks[0]?.status, 'fail');

  const { evidence, ...unknownCheck } = staticCheck[0];
  assert.equal(evidence, 'static');
  const unclassified = [unknownCheck];
  const unknown = await gate(t, { results: unclassified });
  assert.equal(unknown.checks[0]?.status, 'fail');

  const skipped = [{ ...exercise[0], status: 'skip' as const }];
  const allSkipped = await gate(t, { results: skipped });
  assert.equal(allSkipped.checks[0]?.status, 'fail');

  const { cacheRoot, runId, job } = await fixture(t);
  await writeFile(join(job.worktreePath, 'src/change.ts'), 'changed\n');
  const silent = await runMissionGate({ cacheRoot, runId, jobId: job.jobId,
    executor: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
  });
  assert.equal(silent.checks[0]?.status, 'fail');

  const failed = await gate(t, { passed: false, results: staticCheck });
  assert.equal(failed.status, 'fail');
  assert.equal(failed.checks[0]?.status, 'fail');
  assert.equal(failed.checks[0]?.summary, undefined);
  assert.deepEqual(failed.checks[0]?.results, staticCheck);
});
