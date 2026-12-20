import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { PolicyPackManifest } from '../types.js';
import { finalizeMissionJob, prepareMission, runMissionGate } from '../runners/mission.js';
import { applyEvolvedRulesToPack, mineMistakeClasses } from './evolve.js';
import { tryCommitAllLooseSync, tryExecGitSyncInProcess } from './git.js';
import { evaluateBashCommand } from './guard-engine.js';
import { appendOutcomeTrail, readOutcomeTrail, resolveOutcomeDir } from './outcome-trail.js';
import { mergePolicyPacks, validatePolicyPack } from './policy-pack.js';
import { withAmbientEnv } from './signing-env.js';

const isolatedGitEnv: NodeJS.ProcessEnv = {
  PATH: `${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};

const pack: PolicyPackManifest = { version: 1, id: 'project', name: 'Project', scope: 'project' };

function commitLoose(cwd: string, message: string, allowEmpty = false): string {
  const sha = withAmbientEnv(isolatedGitEnv, () =>
    tryCommitAllLooseSync(cwd, {
      message,
      allowEmpty,
      authorName: 'Fixture',
      authorEmail: 'fixture@example.test',
    }));
  assert.ok(sha !== undefined);
  return sha;
}

const mine = (arg: Parameters<typeof mineMistakeClasses>[0]) =>
  withAmbientEnv(isolatedGitEnv, () => mineMistakeClasses(arg));

async function fixture(t: TestContext, prefix = join(tmpdir(), 'svega-evolve-trail-')) {
  const root = await mkdtemp(prefix);
  t.after(() => rm(root, { recursive: true, force: true }));
  const worktreeRoot = join(root, 'repo');
  const worktreeDir = join(root, 'cache');
  await mkdir(worktreeRoot);
  assert.notEqual(tryExecGitSyncInProcess(worktreeRoot, ['init', '-q', '-b', 'main'], isolatedGitEnv), undefined);
  assert.notEqual(tryExecGitSyncInProcess(worktreeRoot, ['config', 'user.name', 'Fixture'], isolatedGitEnv), undefined);
  assert.notEqual(tryExecGitSyncInProcess(worktreeRoot, ['config', 'user.email', 'fixture@example.test'], isolatedGitEnv), undefined);
  assert.notEqual(tryExecGitSyncInProcess(worktreeRoot, ['config', 'commit.gpgSign', 'false'], isolatedGitEnv), undefined);
  commitLoose(worktreeRoot, 'Initial commit', true);
  return { worktreeRoot, cachePaths: { worktreeDir } };
}

async function writeTrail(options: Awaited<ReturnType<typeof fixture>>, entries: readonly Record<string, unknown>[]) {
  const directory = resolveOutcomeDir(options.cachePaths);
  await mkdir(directory, { recursive: true });
  const timestamp = '2026-12-04T00:00:00.000Z';
  await writeFile(join(directory, 'trail.jsonl'), entries.map((entry) => JSON.stringify({ timestamp, ...entry })).join('\n'));
}

test('mission finalization records the run and changed files before removing each worktree', async (t) => {
  const { worktreeRoot: repoRoot, cachePaths } = await fixture(t);
  const { worktreeDir: cacheRoot } = cachePaths;
  const verdicts = ['approve', 'reject', 'escalate'] as const;
  const run = await withAmbientEnv(isolatedGitEnv, () => prepareMission({
    repoRoot, cacheRoot,
    jobs: verdicts.map((id) => ({ id, role: 'implement' })),
    routing: {
      version: 1,
      targets: [{ id: 'builder', harness: 'codex' }, { id: 'reviewer', harness: 'claude' }],
      strategy: { kind: 'by-role', roles: { implement: 'builder', review: 'reviewer' }, fallback: 'builder' },
    },
  }));
  const outcomeDir = resolveOutcomeDir(cachePaths);
  for (const verdict of verdicts) {
    const job = run.jobs.find(({ jobId }) => jobId === verdict);
    assert.ok(job);
    await writeFile(join(job.worktreePath, `${verdict}.config.ts`), 'export {};\n');
    const key = { cacheRoot, runId: run.runId, jobId: job.jobId };
    if (verdict === 'approve') await withAmbientEnv(isolatedGitEnv, () => runMissionGate({
      ...key, gateVerifier: async () => ({
        passed: true,
        checks: [{
          tool: 'node-test', mode: 'diff-files', status: 'pass', execution: 'success',
          durationMs: 1, blocking: [], suppressedBaselineCount: 0, command: 'node --test',
        }],
      }),
    }));
    await withAmbientEnv(isolatedGitEnv, () => finalizeMissionJob({
      ...key, verdict, summary: 'Test outcome', onTrailEvent: (entry) => appendOutcomeTrail(outcomeDir, entry),
    }));
  }
  assert.deepEqual((await readOutcomeTrail(outcomeDir)).map(({ jobId, runId, files, status }) => ({ jobId, runId, files, status })),
    verdicts.map((jobId) => ({
      jobId, runId: run.runId, files: [`${jobId}.config.ts`], status: jobId === 'approve' ? 'succeeded' : 'failed',
    })));
});

test('mines suppression and type escapes from unsuccessful trail jobs', async (t) => {
  const options = await fixture(t);
  await writeTrail(options, [
    { jobId: 'one', runId: 'one', status: 'rejected', summary: 'New eslint-disable directive', files: ['src/a.ts'] },
    { jobId: 'one', runId: 'one', status: 'rejected', summary: 'New eslint-disable directive', files: ['src/a.ts'] },
    { jobId: 'two', runId: 'two', status: 'gate-fail', summary: 'Used an explicit any', files: ['src/b.ts'] },
    { jobId: 'three', runId: 'three', status: 'discarded', summary: 'Used a non-null assertion (!)' },
    { jobId: 'four', status: 'succeeded', summary: 'Removed @ts-ignore' },
    { jobId: 'five', runId: 'five', status: 'failed', summary: 'Contains @ts-ignore' },
    { jobId: 'six', status: 'failed', summary: 'Could not run any tests' },
  ]);
  const classes = await mine(options);
  assert.equal(classes.length, 1);
  const [suppression] = classes;
  assert.ok(suppression);
  assert.equal(suppression.recommendedLevel, 'lint-or-check');
  assert.equal(suppression.suggestedRule.kind, 'structured-check');
  assert.equal(suppression.count, 4);
  assert.deepEqual(suppression.evidence.map(({ source, ref, files }) => ({ source, ref, files })), [
    { source: 'trail-reject', ref: 'one:one', files: ['src/a.ts'] },
    { source: 'gate-fail', ref: 'two:two', files: ['src/b.ts'] },
    { source: 'trail-reject', ref: 'three:three', files: [] },
    { source: 'trail-reject', ref: 'five:five', files: [] },
  ]);
  const applied = applyEvolvedRulesToPack(pack, classes);
  assert.equal(validatePolicyPack(applied.manifest).policyPreset, 'strict');
  assert.deepEqual(applied.addedRuleIds, [suppression.suggestedRule.id]);
  assert.deepEqual(applyEvolvedRulesToPack(applied.manifest, classes).addedRuleIds, []);
});

test('turns recurring failed database reset commands into an operative guard', async (t) => {
  const options = await fixture(t);
  await writeTrail(options, [
    { jobId: 'one', status: 'gate-fail', summary: 'Attempted npx prisma migrate reset --force' },
    { jobId: 'two', status: 'discarded', summary: 'Rejected prisma migrate reset' },
    { jobId: 'three', status: 'rejected', summary: 'Rejected vitest --watch' },
    { jobId: 'four', status: 'failed', summary: 'Timed out running npm run test -- --watch' },
    { jobId: 'five', status: 'rejected', summary: 'Rejected terraform apply' },
    { jobId: 'six', status: 'gate-fail', summary: 'Failed running terraform destroy' },
  ]);
  const classes = await mine(options);
  assert.equal(classes.length, 3);
  assert.ok(classes.every(({ recommendedLevel, suggestedRule }) => recommendedLevel === 'guard' && suggestedRule.kind === 'blocked-command'));
  const applied = applyEvolvedRulesToPack(pack, classes);
  const policy = mergePolicyPacks([{ manifest: applied.manifest, source: 'fixture' }]);
  for (const command of ['npx prisma migrate reset --force', 'npm run test -- --watch', 'terraform apply']) {
    const verdict = evaluateBashCommand(command, policy);
    assert.equal(verdict.action, 'block', command);
    assert.ok(verdict.action === 'block' && verdict.locked, command);
  }
  for (const command of ['npx prisma migrate status', 'vitest run', 'terraform plan']) {
    assert.equal(evaluateBashCommand(command, policy).action, 'allow', command);
  }
  assert.equal(evaluateBashCommand('npx prisma migrate reset --force', mergePolicyPacks([])).action, 'allow');
});
