import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { runGenericTest } from './generic.js';

async function fixture(t: test.TestContext) {
  const root = resolveCacheRoot();
  await ensureDir(root);
  const dir = mkdtempSync(join(root, 'svega-generic-entry-evidence-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worktreeRoot = join(dir, 'repo');
  mkdirSync(join(worktreeRoot, 'checks'), { recursive: true });
  writeFileSync(join(worktreeRoot, 'checks', 'load'), '');
  writeFileSync(join(worktreeRoot, 'checks', 'real.cjs'), "require('node:test')('/health', () => {})");
  return { worktreeRoot, cacheRoot: join(dir, 'cache') };
}

const node = JSON.stringify(process.execPath);

test('generic tests never count an empty extensionless Node entry as execution', async (t) => {
  const { worktreeRoot, cacheRoot } = await fixture(t);
  for (const reporter of ['tap', 'spec']) {
    const run = async (args: string, file?: string) => {
      const result = await runGenericTest({
        worktreeRoot, cacheRoot, mode: 'unit', trustStatus: 'trusted',
        spec: { command: `${node} --test --test-reporter=${reporter} ${args}` },
        ...(file === undefined ? {} : { file }),
      });
      assert.equal(result.exitCode, 0, result.stderr);
      return result.execution?.status;
    };
    assert.equal(await run('checks/load'), 'unknown', reporter);
    assert.equal(await run('', 'checks/load'), 'unknown', reporter);
    assert.equal(await run('checks/real.cjs'), 'success', reporter);
    assert.equal(await run('checks/load checks/real.cjs'), 'success', reporter);
  }
});

test('keeps the whitespace in a Node entry name before resolving it', async (t) => {
  const { worktreeRoot, cacheRoot } = await fixture(t);
  const entries = ['smoke ', ' lead', ' both ', 'two  spaces', 'tab\there', 'end\t', '\tstart', 'a#b '];
  for (const entry of entries) writeFileSync(join(worktreeRoot, entry), '');
  writeFileSync(join(worktreeRoot, 'skip.cjs'), "require('node:test').skip(' later ')");
  writeFileSync(join(worktreeRoot, 'spaced.cjs'), "require('node:test')(' smoke ', () => {})");
  writeFileSync(join(worktreeRoot, 'suite.cjs'), "const { describe, it } = require('node:test'); describe(' suite ', () => it(' two  spaces ', () => {}))");
  for (const reporter of ['tap', 'spec']) {
    const run = async (...args: readonly string[]) => {
      const quoted = args.map((arg) => `'${arg}'`).join(' ');
      const result = await runGenericTest({
        worktreeRoot, cacheRoot, mode: 'unit', trustStatus: 'trusted',
        spec: { command: `${node} --test --test-reporter=${reporter} ${quoted}` },
      });
      assert.equal(result.exitCode, 0, result.stderr);
      return result.execution?.status;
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
