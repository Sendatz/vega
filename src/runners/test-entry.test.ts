import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { resolveCachePaths } from '../core/cache.js';
import { mergePolicyPacks } from '../core/policy-pack.js';
import { runGenericCustomChecks, runGenericTest } from './generic.js';
import { runTsJsTest } from './ts-js.js';

async function fixture(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'svega-test-entry-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const worktreeRoot = join(directory, 'target');
  await mkdir(join(worktreeRoot, 'client', 'checks'), { recursive: true });
  await mkdir(join(worktreeRoot, 'checks'));
  await Promise.all([
    writeFile(join(worktreeRoot, 'checks', 'load'), ''),
    writeFile(join(worktreeRoot, 'client', 'checks', 'load'), ''),
    writeFile(join(worktreeRoot, 'shared'), ''),
    writeFile(join(worktreeRoot, 'checks', 'real.cjs'), "require('node:test')('/health', () => {})"),
  ]);
  return { worktreeRoot, cacheRoot: join(directory, 'cache') };
}

test('generic tests never count an empty extensionless Node entry as execution', async (context) => {
  const { worktreeRoot, cacheRoot } = await fixture(context);
  for (const reporter of ['tap', 'spec']) {
    const run = async (args: string, file?: string) => {
      const result = await runGenericTest({
        worktreeRoot, cacheRoot, mode: 'unit', trustStatus: 'trusted',
        spec: { command: `node --test --test-reporter=${reporter} ${args}` },
        ...(file === undefined ? {} : { file }),
      });
      assert.equal(result.exitCode, 0, result.stderr);
      return result.execution.status;
    };
    assert.equal(await run('checks/load'), 'unknown', reporter);
    assert.equal(await run('', 'checks/load'), 'unknown', reporter);
    assert.equal(await run('checks/real.cjs'), 'success', reporter);
    assert.equal(await run('checks/load checks/real.cjs'), 'success', reporter);
  }
});

test('custom exercise checks resolve Node entries from their configured directory', async (context) => {
  const { worktreeRoot, cacheRoot } = await fixture(context);
  const check = (id: string, args: string) => ({
    id, cwd: 'client', tool: 'node-test' as const, command: `node --test --test-reporter=tap ${args}`,
  });
  const results = await runGenericCustomChecks({
    profile: {
      stack: 'node-ts', worktreeRoot, worktreeId: 'fixture', projectName: 'fixture', baseRef: 'HEAD', baseSha: 'base',
      scope: { baseRef: 'HEAD', baseSha: 'base', changedFiles: [], changedLines: new Map() },
      workspaceRoots: [], policyPreset: 'standard',
    },
    cachePaths: resolveCachePaths('node-ts', 'fixture', { SVEGA_CACHE_DIR: cacheRoot }),
    svegaRoot: cacheRoot,
    trustStatus: 'trusted',
    policy: mergePolicyPacks([], { overlay: {
      checks: [check('empty', 'checks/load'), check('parent', '../shared'), check('real', '../checks/real.cjs')],
    } }),
  });
  assert.deepEqual(results.map((result) => result.execution), ['not-run', 'not-run', 'success']);
});

test('the TypeScript runner never counts an empty extensionless Node entry as execution', async (context) => {
  const { worktreeRoot, cacheRoot } = await fixture(context);
  const run = async (file: string) => {
    const result = await runTsJsTest({ worktreeRoot, cacheRoot, mode: 'unit', file });
    assert.equal(result.tool, 'node-test');
    assert.equal(result.exitCode, 0, result.stderr);
    return result.execution.status;
  };
  assert.equal(await run('checks/load'), 'unknown');
  assert.equal(await run('checks/real.cjs'), 'success');
});

test('keeps the whitespace in a Node entry name before resolving it', async (context) => {
  const { worktreeRoot, cacheRoot } = await fixture(context);
  const entries = ['smoke ', ' lead', ' both ', 'two  spaces', 'tab\there', 'end\t', '\tstart', 'a#b '];
  await Promise.all([
    ...entries.map((entry) => writeFile(join(worktreeRoot, entry), '')),
    writeFile(join(worktreeRoot, 'skip.cjs'), "require('node:test').skip(' later ')"),
    writeFile(join(worktreeRoot, 'spaced.cjs'), "require('node:test')(' smoke ', () => {})"),
    writeFile(join(worktreeRoot, 'suite.cjs'), "const { describe, it } = require('node:test'); describe(' suite ', () => it(' two  spaces ', () => {}))"),
  ]);
  for (const reporter of ['tap', 'spec']) {
    const run = async (...args: readonly string[]) => {
      const quoted = args.map((arg) => `'${arg}'`).join(' ');
      const result = await runGenericTest({
        worktreeRoot, cacheRoot, mode: 'unit', trustStatus: 'trusted',
        spec: { command: `node --test --test-reporter=${reporter} ${quoted}` },
      });
      assert.equal(result.exitCode, 0, result.stderr);
      return result.execution.status;
    };
    for (const entry of entries) {
      const label = `${reporter} ${JSON.stringify(entry)}`;
      assert.equal(await run(entry), 'unknown', label);
      assert.equal(await run(entry, 'skip.cjs'), 'unknown', label);
    }
    assert.equal(await run('smoke ', 'spaced.cjs'), 'success', reporter);
    assert.equal(await run('suite.cjs'), 'success', reporter);
    assert.equal(await run(' lead', 'suite.cjs'), 'success', reporter);
  }
});
