import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { MistakeClass, PolicyPackManifest, ProtectedPathRule } from '../types.js';
import { applyEvolvedRulesToPack, mineMistakeClasses } from './evolve.js';
import { tryCommitAllLooseSync, tryExecGitSyncInProcess } from './git.js';
import { evaluateWritePath } from './guard-engine.js';
import { appendOutcomeTrail, resolveOutcomeDir, type TrailEntry } from './outcome-trail.js';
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

async function fixture(t: TestContext, prefix = join(tmpdir(), 'svega-evolve-')) {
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

test('mines repeated migration reverts into a locked path guard', async (t) => {
  const options = await fixture(t);
  const { worktreeRoot } = options;
  const files = ['db/migrations/001 up.sql', 'db/migrations/nested/002.sql'];
  const commits = [];
  for (const file of files) {
    await mkdir(dirname(join(worktreeRoot, file)), { recursive: true });
    await writeFile(join(worktreeRoot, file), 'SELECT 1;\n');
    const addedSha = commitLoose(worktreeRoot, `Add ${file}`);
    await rm(join(worktreeRoot, file));
    const revertedSha = commitLoose(worktreeRoot, `Revert "Add ${file}"\n\nThis reverts commit ${addedSha}.`);
    commits.unshift(revertedSha);
  }
  const classes = await mine(options);
  assert.equal(classes.length, 1);
  const [migration] = classes;
  assert.ok(migration);
  assert.equal(migration.count, 2);
  assert.equal(migration.recommendedLevel, 'guard');
  assert.equal(migration.suggestedRule.kind, 'protected-path');
  assert.deepEqual(migration.evidence.map(({ source, ref, files }) => ({ source, ref, files })), [
    { source: 'git-revert', ref: commits[0], files: [files[1]] },
    { source: 'git-revert', ref: commits[1], files: [files[0]] },
  ]);
  const applied = applyEvolvedRulesToPack(pack, classes);
  const [rule] = validatePolicyPack(applied.manifest).guard?.protectedPaths ?? [];
  assert.equal(rule?.pattern, 'db/migrations');
  assert.equal(rule?.enforce, 'locked');
  assert.deepEqual(applyEvolvedRulesToPack(applied.manifest, classes).addedRuleIds, []);
  const policy = mergePolicyPacks([{ manifest: applied.manifest, source: 'fixture' }]);
  for (const file of files) {
    const verdict = evaluateWritePath(file, policy);
    assert.ok(verdict.action === 'block' && verdict.locked, file);
    assert.equal(evaluateWritePath(file, mergePolicyPacks([])).action, 'allow', file);
  }
  assert.equal(evaluateWritePath('db/migrations-backup/copy.sql', policy).action, 'allow');
  assert.deepEqual(await mine({ ...options, lookbackCommits: 1 }), []);
  assert.equal((await mine({ ...options, lookbackCommits: 1, minOccurrences: 1 })).length, 1);
});

test('applies selected pack rules once and rejects invalid additions', () => {
  const manifest: PolicyPackManifest = {
    ...pack,
    guard: { blockedCommands: [{ id: 'existing', match: 'deploy', reason: 'Review required', suggestedCommand: 'review' }] },
  };
  const pathRule = {
    id: 'protect-migrations', pattern: 'db/migrations', matchMode: 'prefix', enforce: 'locked',
    reason: 'Repeated reverts.', suggestedCommand: 'Request review.',
  } satisfies ProtectedPathRule;
  const migration: MistakeClass = {
    id: 'migration-edits', title: 'Protect migrations', count: 2, evidence: [], recommendedLevel: 'guard',
    suggestedRule: {
      kind: 'protected-path', id: pathRule.id, summary: 'Repeated reverts.',
      snippet: { guard: { protectedPaths: [pathRule] } },
    },
  };
  assert.deepEqual(applyEvolvedRulesToPack(manifest, [migration], []), { manifest, addedRuleIds: [] });
  assert.throws(() => applyEvolvedRulesToPack(manifest, [migration], [migration.id, 'wrong-id', 'another-id']),
    /unknown.*wrong-id.*another-id/i);
  assert.deepEqual(applyEvolvedRulesToPack(manifest, [migration], [pathRule.id]).addedRuleIds, [pathRule.id]);
  const applied = applyEvolvedRulesToPack(manifest, [migration, migration], [migration.id]);
  assert.deepEqual(applied.addedRuleIds, [pathRule.id]);
  assert.deepEqual(validatePolicyPack(applied.manifest).guard, { ...manifest.guard, protectedPaths: [pathRule] });
  assert.deepEqual(applyEvolvedRulesToPack(applied.manifest, [migration]), {
    manifest: applied.manifest, addedRuleIds: [],
  });
  assert.equal(manifest.guard?.protectedPaths, undefined);
  assert.throws(() => applyEvolvedRulesToPack(manifest, [{
    ...migration, suggestedRule: { ...migration.suggestedRule, snippet: { guard: { protectedPaths: [{ ...pathRule, pattern: '' }] } } },
  }]), /pattern/);
});

async function writeTrail(options: Awaited<ReturnType<typeof fixture>>, entries: readonly Record<string, unknown>[]) {
  const directory = resolveOutcomeDir(options.cachePaths);
  await mkdir(directory, { recursive: true });
  const timestamp = '2026-12-04T00:00:00.000Z';
  await writeFile(join(directory, 'trail.jsonl'), entries.map((entry) => JSON.stringify({ timestamp, ...entry })).join('\n'));
}

test('mines separate runs of the same trail job with their changed files', async (t) => {
  const options = await fixture(t);
  const directory = resolveOutcomeDir(options.cachePaths);
  const entry = {
    timestamp: '2026-12-04T00:00:00.000Z', jobId: 'config-review', status: 'failed',
    summary: 'Rejected config change', files: ['app.config.ts'],
  } satisfies TrailEntry;
  await appendOutcomeTrail(directory, { ...entry, runId: 'run-a' });
  await appendOutcomeTrail(directory, { ...entry, runId: 'run-b' });
  await appendOutcomeTrail(directory, { ...entry, runId: 'run-a' });
  const [config] = await mine(options);
  assert.equal(config?.count, 2);
  assert.deepEqual(config.evidence.map(({ ref, files }) => ({ ref, files })), [
    { ref: 'run-a:config-review', files: entry.files }, { ref: 'run-b:config-review', files: entry.files },
  ]);
});

test('counts two failed jobs from the same mission as separate occurrences', async (t) => {
  const options = await fixture(t);
  const entry = { runId: 'run-1', status: 'failed', summary: 'Rejected config change', files: ['app.config.ts'] };
  await writeTrail(options, [{ ...entry, jobId: 'job-a' }, { ...entry, jobId: 'job-b' }]);
  const [config] = await mine({ ...options, minOccurrences: 1 });
  assert.equal(config?.count, 2);
  assert.deepEqual(config.evidence.map(({ ref }) => ref), ['run-1:job-a', 'run-1:job-b']);
});

test('keys legacy job occurrences by timestamp or line index', async (t) => {
  const options = await fixture(t);
  const entry = { jobId: 'check-migrations', status: 'failed', changedFiles: ['db/migrations/001.sql'] };
  await writeTrail(options, [entry, entry, { ...entry, timestamp: undefined }]);
  const [migration] = await mine(options);
  assert.equal(migration?.count, 2);
  assert.deepEqual(migration.evidence.map(({ ref, files }) => ({ ref, files })), [
    { ref: 'check-migrations:2026-12-04T00:00:00.000Z', files: entry.changedFiles },
    { ref: 'check-migrations:2', files: entry.changedFiles },
  ]);
});

test('requires regression coverage for recurring fixes to the same module', async (t) => {
  const options = await fixture(t);
  const { worktreeRoot } = options;
  const fixes = [
    { file: 'src/parser/token.ts', subject: 'fix(parser): handle an empty token' },
    { file: 'src/parser/format.ts', subject: 'Bugfix: handle long input' },
    { file: 'src/unrelated/cache.ts', subject: 'hotfix: handle a missing cache' },
  ];
  for (const { file, subject } of fixes) {
    await mkdir(dirname(join(worktreeRoot, file)), { recursive: true });
    await writeFile(join(worktreeRoot, file), 'export {};\n');
    commitLoose(worktreeRoot, subject);
  }
  const classes = await mine(options);
  assert.equal(classes.length, 1);
  const [regression] = classes;
  assert.ok(regression);
  assert.equal(regression.recommendedLevel, 'test');
  assert.equal(regression.suggestedRule.kind, 'review-criterion');
  assert.deepEqual(regression.evidence.map(({ source, files }) => [source, files]), [
    ['git-fix', ['src/parser/format.ts']], ['git-fix', ['src/parser/token.ts']],
  ]);
  const { reviewCriteria } = applyEvolvedRulesToPack(pack, classes).manifest;
  assert.equal(reviewCriteria?.[0]?.severity, 'blocking');
  assert.match(reviewCriteria?.[0]?.description ?? '', /regression test.*src\/parser/i);
});
