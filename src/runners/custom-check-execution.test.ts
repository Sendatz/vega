import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ensureDir, resolveCachePaths, resolveCacheRoot } from '../core/cache.js';
import { mergePolicyPacks } from '../core/policy-pack.js';
import { applyRatchet } from '../core/ratchet.js';
import type { CustomCheckDefinition, StaticCheckOptions } from '../types.js';
import { runGenericCustomChecks } from './generic.js';

async function fixture(context: TestContext, checks: readonly CustomCheckDefinition[]): Promise<StaticCheckOptions> {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const directory = await mkdtemp(join(cacheRoot, 'custom-check-execution-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const worktreeRoot = join(directory, 'target');
  await mkdir(worktreeRoot);
  return {
    profile: {
      stack: 'node-ts', worktreeRoot, worktreeId: 'fixture', projectName: 'fixture', baseRef: 'HEAD', baseSha: 'base',
      scope: { baseRef: 'HEAD', baseSha: 'base', changedFiles: [], changedLines: new Map() },
      workspaceRoots: [], policyPreset: 'standard',
    },
    cachePaths: resolveCachePaths('node-ts', 'fixture', { SVEGA_CACHE_DIR: join(directory, 'cache') }),
    svegaRoot: directory,
    policy: mergePolicyPacks([], { overlay: { checks } }),
  };
}

test('test tools need an observed pass in the configured working directory', async (context) => {
  const cwd = 'client app';
  const node = (id: string, file: string) => ({
    id, cwd, tool: 'node-test' as const, command: `node --test --test-reporter=tap ${file}`,
  });
  const options = await fixture(context, [
    node('pass', 'pass.cjs'), node('empty', 'load'), node('parent', '../shared'), node('skip', 'skip.cjs'),
    node('zero', ''), { id: 'plain', tool: 'vitest', command: 'printf "ready"', evidence: 'exercise' },
  ]);
  const root = options.profile.worktreeRoot;
  await mkdir(join(root, cwd));
  await writeFile(join(root, cwd, 'pass.cjs'), "require('node:test')('adds numbers', () => {})");
  await writeFile(join(root, cwd, 'skip.cjs'), "require('node:test').skip('later', () => {})");
  await writeFile(join(root, cwd, 'load'), '');
  await writeFile(join(root, 'shared'), '');

  const results = await runGenericCustomChecks({ ...options, trustStatus: 'trusted' });
  for (const result of results) {
    assert.equal(result.error, undefined);
    assert.deepEqual(result.findings, []);
  }
  assert.deepEqual(results.map(({ customCheckId, execution }) => [customCheckId, execution]), [
    ['pass', 'success'], ['empty', 'not-run'], ['parent', 'not-run'], ['skip', 'not-run'],
    ['zero', 'not-run'], ['plain', 'not-run'],
  ]);
});

test('ratcheting preserves the declared evidence and process result even for a suppressed failure', async (context) => {
  const options = await fixture(context, [
    { id: 'static', tool: 'tsc', command: 'exit 0', evidence: 'static' },
    { id: 'driver', command: 'exit 0', evidence: 'exercise' },
    { id: 'undeclared', command: 'printf "Tests: 1 passed, 1 total"' },
    { id: 'failed', tool: 'node-test', command: 'printf "details" >&2; exit 7', ratchetMode: 'diff-files' },
  ]);
  const results = await runGenericCustomChecks({ ...options, trustStatus: 'trusted' });
  const selected = results.map((result) => applyRatchet(result, options.profile.scope));
  for (const checks of [results, selected]) {
    assert.deepEqual(checks.map(({ customCheckId, evidence, execution }) => [customCheckId, evidence, execution]), [
      ['static', 'static', 'success'], ['driver', 'exercise', 'success'],
      ['undeclared', undefined, 'success'], ['failed', undefined, 'failure'],
    ]);
  }
  assert.deepEqual(results[3]?.findings.map(({ ruleId, message }) => [ruleId, message]), [['exit-code', 'details']]);
  assert.equal(selected[3]?.status, 'pass');
  assert.equal(selected[3]?.suppressedBaselineCount, 1);
});

test('blocked commands, invalid paths and startup failures report no execution', async (context) => {
  const options = await fixture(context, [
    { id: 'outside', cwd: '..', command: 'exit 0', evidence: 'exercise' },
    { id: 'startup', cwd: 'file', command: 'exit 0' },
  ]);
  await writeFile(join(options.profile.worktreeRoot, 'file'), '');
  const [blocked] = await runGenericCustomChecks({ ...options, trustStatus: 'untrusted' });
  assert.match(blocked?.error ?? '', /svega trust approve/);
  assert.equal(blocked?.execution, 'not-run');

  const results = await runGenericCustomChecks({ ...options, trustStatus: 'trusted' });
  assert.deepEqual(results.map(({ customCheckId, evidence, execution }) => [customCheckId, evidence, execution]), [
    ['outside', 'exercise', 'not-run'], ['startup', undefined, 'not-run'],
  ]);
  for (const result of results) assert.ok(result.error);
});

test('a parent-relative custom test runs from its configured working directory', async (context) => {
  const options = await fixture(context, [
    { id: 'parent', cwd: 'client', tool: 'node-test', command: 'node --test --test-reporter=tap ../checks/real.cjs' },
    { id: 'load-only', cwd: 'client', tool: 'node-test', command: 'node --test --test-reporter=tap ../checks/load' },
  ]);
  const root = options.profile.worktreeRoot;
  await mkdir(join(root, 'client'));
  await mkdir(join(root, 'checks'));
  await mkdir(join(root, 'unrelated', 'checks'), { recursive: true });
  await writeFile(join(root, 'checks', 'real.cjs'), "require('node:test')('selected test passes', () => require('node:assert/strict').equal(1 + 1, 2))");
  await writeFile(join(root, 'checks', 'load'), '');
  await writeFile(join(root, 'unrelated', 'checks', 'real.cjs'), "require('node:test')('decoy fails', () => { throw new Error('decoy'); })");

  const results = await runGenericCustomChecks({ ...options, trustStatus: 'trusted' });
  assert.deepEqual(results.map(({ customCheckId, execution, findings }) => [customCheckId, execution, findings]), [
    ['parent', 'success', []], ['load-only', 'not-run', []],
  ]);
});
