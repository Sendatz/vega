import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { runGenericTest } from './generic.js';
import { mapBounded } from './test-evidence.test.fixture.js';

async function fixture(t: test.TestContext) {
  const root = resolveCacheRoot();
  await ensureDir(root);
  const dir = mkdtempSync(join(root, 'svega-generic-entry-'));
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
  await Promise.all(['tap', 'spec'].map(async (reporter) => {
    const run = async (args: string, file?: string) => {
      const r = await runGenericTest({
        worktreeRoot, cacheRoot, mode: 'unit', trustStatus: 'trusted',
        spec: { command: `${node} --test --test-reporter=${reporter} ${args}` },
        ...(file === undefined ? {} : { file }),
      });
      assert.equal(r.exitCode, 0, r.stderr);
      return r.execution?.status;
    };
    const res = await Promise.all([
      run('checks/load'), run('', 'checks/load'), run('checks/real.cjs'), run('checks/load checks/real.cjs'),
    ]);
    assert.deepEqual(res, ['unknown', 'unknown', 'success', 'success'], reporter);
  }));
});

test('keeps the whitespace in a Node entry name before resolving it', async (t) => {
  const { worktreeRoot, cacheRoot } = await fixture(t);
  const entries = ['smoke ', ' lead', ' both ', 'two  spaces', 'tab\there', 'end\t', '\tstart', 'a#b '];
  for (const entry of entries) writeFileSync(join(worktreeRoot, entry), '');
  writeFileSync(join(worktreeRoot, 'skip.cjs'), "require('node:test').skip(' later ')");
  writeFileSync(join(worktreeRoot, 'spaced.cjs'), "require('node:test')(' smoke ', () => {})");
  writeFileSync(join(worktreeRoot, 'suite.cjs'), "const { describe, it } = require('node:test'); describe(' suite ', () => it(' two  spaces ', () => {}))");
  await Promise.all(['tap', 'spec'].map(async (rep) => {
    const run = async (...args: readonly string[]) => {
      const q = args.map((a) => `'${a}'`).join(' ');
      const r = await runGenericTest({
        worktreeRoot, cacheRoot, mode: 'unit', trustStatus: 'trusted',
        spec: { command: `${node} --test --test-reporter=${rep} ${q}` },
      });
      assert.equal(r.exitCode, 0, r.stderr);
      return r.execution?.status;
    };
    await mapBounded(entries, async (entry) => {
      const [alone, skip] = await Promise.all([run(entry), run(entry, 'skip.cjs')]);
      assert.deepEqual([alone, skip], ['unknown', 'unknown'], `${rep} ${entry}`);
    }, 2);
    const tail = await Promise.all([run('smoke ', 'spaced.cjs'), run('suite.cjs'), run(' lead', 'suite.cjs')]);
    assert.deepEqual(tail, ['success', 'success', 'success'], rep);
  }));
});
