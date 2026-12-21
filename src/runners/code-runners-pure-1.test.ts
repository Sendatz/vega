import assert from 'node:assert/strict';

import { join } from 'node:path';

import { test } from 'node:test';

import { parseDepcruiseJson, parseTscOutput } from '../core/finding-parsers.js';

import { mergePolicyPacks } from '../core/policy-pack.js';

import { applyRatchet, buildBaselineSnapshot } from '../core/ratchet.js';

import { runTsJsPolicyAudit, runTsJsStaticChecks } from './ts-js.js';

import { fixture, put } from './code-runners.test.fixture.js';

test('parses TypeScript diagnostics with and without source locations', () => {
  const root = process.cwd();
  assert.deepEqual(parseTscOutput([
    `${join(root, 'packages', 'web', 'source (legacy).ts')}(8,4): error TS2322: Type mismatch.`,
    '  More detail.',
    'error TS18003: No inputs were found.',
  ].join('\r\n'), root), [
    {
      tool: 'tsc', ruleId: 'TS2322', file: 'packages/web/source (legacy).ts',
      line: 8, column: 4, severity: 'error', message: 'Type mismatch.\n  More detail.',
    },
    {
      tool: 'tsc', ruleId: 'TS18003', file: 'tsconfig.json',
      line: 1, severity: 'error', message: 'No inputs were found.',
    },
  ]);
});

test('parses dependency-cruiser violations and handles malformed output', () => {
  const root = process.cwd();
  const output = JSON.stringify({ summary: { violations: [
    { from: join(root, 'packages', 'a.ts'), to: 'packages/b.ts', rule: { name: 'layers', severity: 'error' } },
    { from: 'packages/b.ts', to: 'packages/c.ts', rule: { name: 'unused', severity: 'warn' } },
    { from: 'packages/c.ts', to: 'packages/d.ts', rule: { name: 'info-only', severity: 'info' } },
    { from: null },
  ] } });
  assert.deepEqual(parseDepcruiseJson(output, root).map(({ tool, ruleId, file, line, severity }) =>
    [tool, ruleId, file, line, severity]), [
    ['depcruise', 'layers', 'packages/a.ts', 1, 'error'],
    ['depcruise', 'unused', 'packages/b.ts', 1, 'warn'],
  ]);
  assert.deepEqual(parseDepcruiseJson('unexpected log', root), []);
});

test('strict policy scans configured workspace directories for both rules', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  const source = 'export const value = (input: any) => input!;';
  await put(root, 'packages/cli/main.mts', source);
  await put(root, 'packages/web/ui.tsx', source);
  await put(root, 'packages/excluded/generated.ts', source);
  await put(root, 'packages/cli/node_modules/vendor/index.ts', source);
  await put(root, 'outside.ts', source);
  const result = await runTsJsPolicyAudit({
    ...options,
    profile: { ...options.profile, policyPreset: 'strict', workspaceRoots: ['packages/*', '!packages/excluded'] },
  });
  assert.equal(result.error, undefined);
  assert.deepEqual(result.findings.map(({ file, ruleId, line }) => [file, ruleId, line]), [
    ['packages/cli/main.mts', 'ts/no-explicit-any', 1],
    ['packages/cli/main.mts', 'ts/no-non-null-assertion', 1],
    ['packages/web/ui.tsx', 'ts/no-explicit-any', 1],
    ['packages/web/ui.tsx', 'ts/no-non-null-assertion', 1],
  ]);
});

test('policy audits a workspace explicitly set to the project root', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  await put(root, 'tool.cts', 'export const value = (input: unknown) => input!;');
  const result = await runTsJsPolicyAudit({
    ...options, profile: { ...options.profile, workspaceRoots: ['.'] },
  });
  assert.deepEqual(result.findings.map(({ file }) => file), ['tool.cts']);
});

test('standard policy overrides the profile and allows baselined assertions', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  await put(root, 'module.ts', 'export const value = (input: any) => input!;');
  const result = await runTsJsPolicyAudit({
    ...options, profile: { ...options.profile, policyPreset: 'strict' },
    policy: mergePolicyPacks([], { policyPreset: 'standard' }),
  });
  assert.deepEqual(result.findings.map(({ ruleId }) => ruleId), ['ts/no-non-null-assertion']);
  assert.equal(result.mode, 'baseline-fingerprint');
  assert.equal(applyRatchet(result, options.profile.scope).status, 'fail');
  assert.equal(applyRatchet(result, options.profile.scope, buildBaselineSnapshot(result.findings)).status, 'pass');
});

test('off policy returns immediately without reading the worktree', async (context) => {
  const options = await fixture(context);
  const result = await runTsJsPolicyAudit({
    ...options,
    profile: { ...options.profile, worktreeRoot: join(options.profile.worktreeRoot, 'unavailable'), policyPreset: 'off' },
  });
  assert.equal(result.error, undefined);
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.skip, { kind: 'disabled', reason: 'policy preset is off' });
});

test('static checks omit unavailable dependency-cruiser and audit explicit target files', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  await put(root, 'packages/cli/index.ts', 'export const value = (input: unknown) => input!;');
  await put(root, 'tools/task.ts', 'export const value = (input: unknown) => input!;');
  const result = await runTsJsStaticChecks({
    ...options,
    profile: { ...options.profile, workspaceRoots: ['packages/*'] },
    targetFiles: [join(root, 'tools/task.ts'), 'tools/task.ts', 'tools/deleted.ts'],
  });
  assert.deepEqual(result.map(({ tool, findings }) => [tool, findings.map(({ file }) => file)]), [
    ['tsc', []],
    ['policy', ['tools/task.ts']],
  ]);
  assert.equal(result[0]?.skip?.kind, 'no-input');
});
