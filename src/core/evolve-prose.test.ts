import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { PolicyPackManifest } from '../types.js';
import {
  auditRedundantProse, buildEvolveReport, formatEvolveReportMarkdown, formatEvolveReportText,
} from './evolve.js';
import { ensureDir, resolveCacheRoot } from './cache.js';
import { tryCommitAllLooseSync, tryExecGitSyncInProcess } from './git.js';
import { evaluateWritePath } from './guard-engine.js';
import { resolveOutcomeDir } from './outcome-trail.js';
import { mergePolicyPacks } from './policy-pack.js';
import { withAmbientEnv } from './signing-env.js';

const isolatedGitEnv: NodeJS.ProcessEnv = {
  PATH: `${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};

const pack: PolicyPackManifest = { version: 1, id: 'project', name: 'Project', scope: 'project' };

const auditProse = (arg: Parameters<typeof auditRedundantProse>[0]) =>
  withAmbientEnv(isolatedGitEnv, () => auditRedundantProse(arg));

async function fixture(t: TestContext, prefix = join(tmpdir(), 'svega-evolve-prose-')) {
  const root = await mkdtemp(prefix);
  t.after(() => rm(root, { recursive: true, force: true }));
  const worktreeRoot = join(root, 'repo');
  const worktreeDir = join(root, 'cache');
  await mkdir(worktreeRoot);
  assert.notEqual(tryExecGitSyncInProcess(worktreeRoot, ['init', '-q', '-b', 'main'], isolatedGitEnv), undefined);
  assert.notEqual(tryExecGitSyncInProcess(worktreeRoot, ['config', 'user.name', 'Fixture'], isolatedGitEnv), undefined);
  assert.notEqual(tryExecGitSyncInProcess(worktreeRoot, ['config', 'user.email', 'fixture@example.test'], isolatedGitEnv), undefined);
  assert.notEqual(tryExecGitSyncInProcess(worktreeRoot, ['config', 'commit.gpgSign', 'false'], isolatedGitEnv), undefined);
  const sha = withAmbientEnv(isolatedGitEnv, () =>
    tryCommitAllLooseSync(worktreeRoot, {
      message: 'Initial commit',
      allowEmpty: true,
      authorName: 'Fixture',
      authorEmail: 'fixture@example.test',
    }));
  assert.ok(sha !== undefined);
  return { worktreeRoot, cachePaths: { worktreeDir } };
}

async function writeTrail(options: Awaited<ReturnType<typeof fixture>>, entries: readonly Record<string, unknown>[]) {
  const directory = resolveOutcomeDir(options.cachePaths);
  await mkdir(directory, { recursive: true });
  const timestamp = '2026-12-04T00:00:00.000Z';
  await writeFile(join(directory, 'trail.jsonl'), entries.map((entry) => JSON.stringify({ timestamp, ...entry })).join('\n'));
}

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
  assert.deepEqual(await auditProse({ worktreeRoot, policy }), [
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
  assert.deepEqual(await auditProse({ worktreeRoot, policy }), [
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
  assert.deepEqual(await auditProse({ worktreeRoot, policy }), matched.map(([text, alreadyEnforcedBy], index) =>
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
    assert.deepEqual(await auditProse({ worktreeRoot, policy }), matched.map(([, alreadyEnforcedBy], index) =>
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
  const report = await withAmbientEnv(isolatedGitEnv, () =>
    buildEvolveReport({ ...options, policy: mergePolicyPacks([]), minOccurrences: 1, now }));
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
