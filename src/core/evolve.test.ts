import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { MistakeClass, PolicyPackManifest, ProtectedPathRule } from '../types.js';
import { finalizeMissionJob, prepareMission, runMissionGate } from '../runners/mission.js';
import {
  applyEvolvedRulesToPack, auditRedundantProse, buildEvolveReport, formatEvolveReportMarkdown, formatEvolveReportText, mineMistakeClasses,
} from './evolve.js';
import { ensureDir, resolveCacheRoot } from './cache.js';
import { execGit } from './git.js';
import { evaluateBashCommand, evaluateWritePath } from './guard-engine.js';
import { appendOutcomeTrail, readOutcomeTrail, resolveOutcomeDir, type TrailEntry } from './outcome-trail.js';
import { mergePolicyPacks, validatePolicyPack } from './policy-pack.js';

const pack: PolicyPackManifest = { version: 1, id: 'project', name: 'Project', scope: 'project' };

async function fixture(t: TestContext, prefix = join(tmpdir(), 'svega-evolve-')) {
  const root = await mkdtemp(prefix);
  t.after(() => rm(root, { recursive: true, force: true }));
  const worktreeRoot = join(root, 'repo');
  const worktreeDir = join(root, 'cache');
  await mkdir(worktreeRoot);
  await execGit(worktreeRoot, ['init', '-q']);
  await execGit(worktreeRoot, ['config', 'user.name', 'Fixture']);
  await execGit(worktreeRoot, ['config', 'user.email', 'fixture@example.test']);
  await execGit(worktreeRoot, ['config', 'commit.gpgSign', 'false']);
  await execGit(worktreeRoot, ['commit', '-qm', 'Initial commit', '--allow-empty']);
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
    await execGit(worktreeRoot, ['add', '--', file]);
    await execGit(worktreeRoot, ['commit', '-qm', `Add ${file}`]);
    await execGit(worktreeRoot, ['revert', '--no-edit', 'HEAD']);
    commits.unshift((await execGit(worktreeRoot, ['rev-parse', 'HEAD'])).trim());
  }
  const classes = await mineMistakeClasses(options);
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
  assert.deepEqual(await mineMistakeClasses({ ...options, lookbackCommits: 1 }), []);
  assert.equal((await mineMistakeClasses({ ...options, lookbackCommits: 1, minOccurrences: 1 })).length, 1);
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
  const [config] = await mineMistakeClasses(options);
  assert.equal(config?.count, 2);
  assert.deepEqual(config.evidence.map(({ ref, files }) => ({ ref, files })), [
    { ref: 'run-a:config-review', files: entry.files }, { ref: 'run-b:config-review', files: entry.files },
  ]);
});

test('counts two failed jobs from the same mission as separate occurrences', async (t) => {
  const options = await fixture(t);
  const entry = { runId: 'run-1', status: 'failed', summary: 'Rejected config change', files: ['app.config.ts'] };
  await writeTrail(options, [{ ...entry, jobId: 'job-a' }, { ...entry, jobId: 'job-b' }]);
  const [config] = await mineMistakeClasses({ ...options, minOccurrences: 1 });
  assert.equal(config?.count, 2);
  assert.deepEqual(config.evidence.map(({ ref }) => ref), ['run-1:job-a', 'run-1:job-b']);
});

test('keys legacy job occurrences by timestamp or line index', async (t) => {
  const options = await fixture(t);
  const entry = { jobId: 'check-migrations', status: 'failed', changedFiles: ['db/migrations/001.sql'] };
  await writeTrail(options, [entry, entry, { ...entry, timestamp: undefined }]);
  const [migration] = await mineMistakeClasses(options);
  assert.equal(migration?.count, 2);
  assert.deepEqual(migration.evidence.map(({ ref, files }) => ({ ref, files })), [
    { ref: 'check-migrations:2026-12-04T00:00:00.000Z', files: entry.changedFiles },
    { ref: 'check-migrations:2', files: entry.changedFiles },
  ]);
});

test('mission finalization records the run and changed files before removing each worktree', async (t) => {
  const { worktreeRoot: repoRoot, cachePaths } = await fixture(t);
  const { worktreeDir: cacheRoot } = cachePaths;
  const verdicts = ['approve', 'reject', 'escalate'] as const;
  const run = await prepareMission({
    repoRoot, cacheRoot,
    jobs: verdicts.map((id) => ({ id, role: 'implement' })),
    routing: {
      version: 1,
      targets: [{ id: 'builder', harness: 'codex' }, { id: 'reviewer', harness: 'claude' }],
      strategy: { kind: 'by-role', roles: { implement: 'builder', review: 'reviewer' }, fallback: 'builder' },
    },
  });
  const outcomeDir = resolveOutcomeDir(cachePaths);
  for (const verdict of verdicts) {
    const job = run.jobs.find(({ jobId }) => jobId === verdict);
    assert.ok(job);
    await writeFile(join(job.worktreePath, `${verdict}.config.ts`), 'export {};\n');
    const key = { cacheRoot, runId: run.runId, jobId: job.jobId };
    if (verdict === 'approve') await runMissionGate({
      ...key, gateVerifier: async () => ({
        passed: true,
        checks: [{
          tool: 'node-test', mode: 'diff-files', status: 'pass', execution: 'success',
          durationMs: 1, blocking: [], suppressedBaselineCount: 0, command: 'node --test',
        }],
      }),
    });
    await finalizeMissionJob({
      ...key, verdict, summary: 'Test outcome', onTrailEvent: (entry) => appendOutcomeTrail(outcomeDir, entry),
    });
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
  const classes = await mineMistakeClasses(options);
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
  const classes = await mineMistakeClasses(options);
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
    await execGit(worktreeRoot, ['add', '--', file]);
    await execGit(worktreeRoot, ['commit', '-qm', subject]);
  }
  const classes = await mineMistakeClasses(options);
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

test('audits only mechanically redundant instruction lines outside of fences', async (t) => {
  const { worktreeRoot } = await fixture(t);
  const instructions = [
    '# Instructions',
    '1. Never edit `db/migrations/*`.',
    '- Do not run `git push --force`.',
    'Never add `eslint-disable` or `@ts-ignore`.',
    'Never use a force-push without checking with the owner.',
    'Review the intent and rollout risks before editing `db/migrations/*`.',
    'Never run `git push --force` or merge a disputed PR.',
    'Do not edit `src/unprotected.ts`.',
    '````sh',
    'Never run git push --force.',
    '```',
    'Never edit db/migrations/*.',
    '````',
    '~~~text',
    'Never run git push --force.',
    '~~~',
    'Never run deploy preview.',
    'Do not execute `deploy production`.',
    'Never run git push --force as an example.',
  ];
  await writeFile(join(worktreeRoot, 'AGENTS.md'), instructions.join('\n'));
  await mkdir(join(worktreeRoot, '.cursor/rules'), { recursive: true });
  await writeFile(join(worktreeRoot, '.cursor/rules/infra.mdc'), 'Never run terraform apply.\n');
  const manifest: PolicyPackManifest = {
    ...pack,
    guard: {
      protectedPaths: [{
        id: 'migrations', pattern: 'db/migrations/*', reason: 'Sensitive', suggestedCommand: 'review',
      }],
      blockedCommands: [
        {
          id: 'preview', match: '^deploy preview$', isRegex: true, disabled: true,
          reason: 'Preview must be reviewed', suggestedCommand: 'review',
        },
        {
          id: 'prod', match: '^deploy production$', isRegex: true,
          reason: 'Production must be reviewed', suggestedCommand: 'review',
        },
      ],
    },
  };
  const policy = mergePolicyPacks([{ manifest, source: 'fixture' }]);
  assert.deepEqual(await auditRedundantProse({ worktreeRoot, policy }), [
    { file: '.cursor/rules/infra.mdc', line: 1, text: 'Never run terraform apply.', alreadyEnforcedBy: 'core/no-destructive-terraform' },
    { file: 'AGENTS.md', line: 2, text: instructions[1], alreadyEnforcedBy: 'migrations' },
    { file: 'AGENTS.md', line: 3, text: instructions[2], alreadyEnforcedBy: 'core/no-force-push' },
    { file: 'AGENTS.md', line: 4, text: instructions[3], alreadyEnforcedBy: 'svega suppression audit' },
    { file: 'AGENTS.md', line: 18, text: instructions[17], alreadyEnforcedBy: 'prod' },
  ]);
});

test('audits absolute prose paths using the same repository root as write guards', async (t) => {
  const { worktreeRoot } = await fixture(t);
  const instructions = [
    `Never edit ${worktreeRoot}/app.config.ts.`,
    `Never edit ${worktreeRoot}/db/migrations/*.sql.`,
    `Never edit ${worktreeRoot}-sibling/db/migrations/*.sql.`,
    `Never edit ${worktreeRoot}/generated/*.ts.`,
  ];
  await writeFile(join(worktreeRoot, 'AGENTS.md'), instructions.join('\n'));
  const rule = { reason: 'Sensitive', suggestedCommand: 'review' };
  const policy = mergePolicyPacks([{ source: 'fixture', manifest: { ...pack, guard: { protectedPaths: [
    { ...rule, id: 'config', pattern: 'app.config.ts', matchMode: 'exact' },
    { ...rule, id: 'migrations', pattern: 'db/migrations', matchMode: 'prefix' },
    { ...rule, id: 'generated', pattern: 'generated/*.ts', matchMode: 'glob' },
  ] } } }]);
  assert.deepEqual(await auditRedundantProse({ worktreeRoot, policy }), [
    { file: 'AGENTS.md', line: 1, text: instructions[0], alreadyEnforcedBy: 'config' },
    { file: 'AGENTS.md', line: 2, text: instructions[1], alreadyEnforcedBy: 'migrations' },
    { file: 'AGENTS.md', line: 4, text: instructions[3], alreadyEnforcedBy: 'generated' },
  ]);
});

test('treats only the exact repository root as literal in absolute prose paths', async (t) => {
  const cache = resolveCacheRoot();
  await ensureDir(cache);
  const options = await fixture(t, join(await realpath(cache), 'svega evolve and [a+b] (c). '));
  const { worktreeRoot } = options;
  const matched = [
    [`Never edit ${worktreeRoot}/app.config.ts.`, 'config'],
    [`Never modify files under ${worktreeRoot}/db/migrations.`, 'migrations'],
    [`Never edit ${worktreeRoot}/db/migrations/*.sql.`, 'migrations'],
    [`Never edit ${worktreeRoot}/generated/*.ts.`, 'generated'],
    [`Never edit \`${worktreeRoot}/generated/a b.ts\`.`, 'generated'],
  ] as const;
  const unmatched = [
    `Never edit ${worktreeRoot}-sibling/app.config.ts.`,
    `Never edit ${worktreeRoot}-sibling/db/migrations/*.sql.`,
    `Never edit ${worktreeRoot}/app.config.ts for documentation.`,
    `Never edit ${worktreeRoot}/app.config.ts in a comment.`,
    `Never edit \`${worktreeRoot}/app.config.ts\` for documentation.`,
    `Never edit ${worktreeRoot}/app.config.ts unless approved.`,
    `Never edit ${worktreeRoot}/db/migrations/a b.sql.`,
    `Never edit ${worktreeRoot}/\`generated/a b.ts\`.`,
    `Never edit the ${worktreeRoot}/app.config.ts.`,
    'Never edit my app.config.ts.',
  ];
  await writeFile(join(worktreeRoot, 'AGENTS.md'), [...matched.map(([text]) => text), ...unmatched].join('\n'));
  const rule = { reason: 'Sensitive', suggestedCommand: 'review' };
  const policy = mergePolicyPacks([{ source: 'fixture', manifest: { ...pack, guard: { protectedPaths: [
    { ...rule, id: 'config', pattern: 'app.config.ts', matchMode: 'exact' },
    { ...rule, id: 'migrations', pattern: 'db/migrations', matchMode: 'prefix' },
    { ...rule, id: 'generated', pattern: 'generated/*.ts', matchMode: 'glob' },
  ] } } }]);
  assert.deepEqual(await auditRedundantProse({ worktreeRoot, policy }), matched.map(([text, alreadyEnforcedBy], index) =>
    ({ file: 'AGENTS.md', line: index + 1, text, alreadyEnforcedBy })));
});

test('claims redundancy only for literal or paired backtick paths', async (t) => {
  const cache = resolveCacheRoot();
  await ensureDir(cache);
  const tick = '\x60';
  const rule = { reason: 'Sensitive', suggestedCommand: 'review' };
  const policy = mergePolicyPacks([{ source: 'fixture', manifest: { ...pack, guard: { protectedPaths: [
    { ...rule, id: 'exact', pattern: 'src/file.ts', matchMode: 'exact' },
    { ...rule, id: 'glob', pattern: 'generated/*.ts', matchMode: 'glob' },
  ] } } }]);
  for (const name of ['plain', 'path with spaces', `tick${tick}root ${tick}pair${tick}`]) {
    const { worktreeRoot } = await fixture(t, join(await realpath(cache), `${name}-`));
    const file = join(worktreeRoot, 'src/file.ts');
    const quote = (path: string) => `${tick}${path}${tick}`;
    const matched: (readonly [string, string])[] = [file, 'src/file.ts']
      .flatMap((path) => [path, quote(path)]).map((path) => [path, 'exact'] as const);
    matched.push([join(worktreeRoot, 'generated/*.ts'), 'glob'], [quote('generated/*.ts'), 'glob']);
    const unmatched = [file, 'src/file.ts', 'generated/*.ts', join(worktreeRoot, 'generated/*.ts')].flatMap((path) =>
      [`${path}${tick}`, `${tick}${path}`, quote(quote(path)), `${quote(path)}${tick}`, `${path} for documentation`]);
    unmatched.push(`${worktreeRoot}/${quote('src/file.ts')}`, `${worktreeRoot}/src/${tick}file.ts`,
      join(worktreeRoot, 'src/sibling.ts'), `${worktreeRoot}-sibling/src/file.ts`);
    const lines = [...matched.map(([path]) => path), ...unmatched].map((path) => `Never edit ${path}.`);
    await writeFile(join(worktreeRoot, 'AGENTS.md'), lines.join('\n'));

    assert.equal(evaluateWritePath(file, policy, worktreeRoot).action, 'block');
    assert.equal(evaluateWritePath(`${file}${tick}`, policy, worktreeRoot).action, 'allow');
    assert.deepEqual(await auditRedundantProse({ worktreeRoot, policy }), matched.map(([, alreadyEnforcedBy], index) =>
      ({ file: 'AGENTS.md', line: index + 1, text: lines[index], alreadyEnforcedBy })));
  }
});

test('reports scan totals, exact evidence and pack snippets in text and Markdown', async (t) => {
  const options = await fixture(t);
  await writeTrail(options, [
    { jobId: 'ignored', status: 'succeeded', summary: 'Finished' },
    { jobId: 'review-1', status: 'rejected', summary: 'Used an explicit any', files: ['src/a.ts'] },
  ]);
  await writeFile(join(options.worktreeRoot, 'AGENTS.md'), 'Never run `git push --force`.\n');
  const now = new Date('2026-12-05T03:04:05.000Z');
  const report = await buildEvolveReport({ ...options, policy: mergePolicyPacks([]), minOccurrences: 1, now });
  assert.equal(report.repoRoot, options.worktreeRoot);
  assert.equal(report.scannedCommits, 1);
  assert.equal(report.scannedTrailEntries, 2);
  assert.equal(report.generatedAt, now.toISOString());
  for (const formatted of [formatEvolveReportText(report), formatEvolveReportMarkdown(report)]) {
    assert.match(formatted, /1 commits?, 2 trail entries/);
    assert.match(formatted, /review-1/);
    assert.match(formatted, /"policyPreset": "strict"/);
    assert.match(formatted, /core\/no-force-push/);
  }
  assert.match(formatEvolveReportMarkdown(report), /^# Evolve report\n/);
  assert.match(formatEvolveReportMarkdown(report), /```json\n/);
  assert.match(formatEvolveReportText(report), /^Evolve report\n/);
});
