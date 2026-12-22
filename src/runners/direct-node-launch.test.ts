import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { previewTestCommand, runGenericTest } from './generic.js';

const short = 'batch (12ms)\nlast';
const multiline = `${short} (7ms)\n✔ ${short}`;
const script = 'check.cjs';
const nodeCommand = `'${process.execPath}' '--test' '--test-reporter=spec' '${multiline}' '${script}'`;

async function fixture(context: test.TestContext) {
  const rootPath = resolveCacheRoot();
  await ensureDir(rootPath);
  const root = await mkdtemp(join(rootPath, 'svega-direct-node-launch-'));
  const worktreeRoot = join(root, 'repo');
  const cacheRoot = join(root, 'cache');
  const marker = join(root, 'verified');
  await mkdir(worktreeRoot);
  await writeFile(join(worktreeRoot, short), '');
  await writeFile(join(worktreeRoot, multiline), '');
  await writeFile(join(worktreeRoot, script), `require('node:test')('arithmetic',()=>{require('node:assert/strict').equal(2+2,4);require('node:fs').appendFileSync(${JSON.stringify(marker)},'1')})`);
  context.after(() => rm(root, { recursive: true, force: true }));
  return { root, worktreeRoot, cacheRoot, marker };
}

function run(
  worktreeRoot: string,
  cacheRoot: string,
  command: string,
  extra: { readonly isolated?: boolean; readonly isolatedCommand?: string; readonly trustStatus?: 'trusted' | 'untrusted'; readonly dryRun?: boolean; readonly file?: string; readonly env?: Readonly<Record<string, string>>; readonly readOnlyWorktree?: boolean } = {},
) {
  const { isolatedCommand, env, readOnlyWorktree, ...options } = extra;
  return runGenericTest({
    worktreeRoot, cacheRoot, mode: 'unit', trustStatus: 'trusted',
    spec: { command, ...(isolatedCommand === undefined ? {} : { isolatedCommand }), ...(env === undefined ? {} : { env }), ...(readOnlyWorktree === undefined ? {} : { readOnlyWorktree }) },
    ...options,
  });
}

describe('direct-node-launch', { concurrency: 2 }, () => {
test('runs the selected normal or isolated literal Node pair directly', async (t) => {
  const { worktreeRoot: wt, cacheRoot, marker } = await fixture(t);
  const [normal, isolated] = await Promise.all([
    run(wt, cacheRoot, nodeCommand),
    run(wt, cacheRoot, 'exit 19', { isolated: true, isolatedCommand: nodeCommand }),
  ]);
  assert.equal(normal.execution?.status, 'success');
  assert.equal(isolated.execution?.status, 'success');
  assert.equal(await readFile(marker, 'utf8'), '11');
  assert.deepEqual(await readdir(cacheRoot), []);
});

test('runs a direct pair under the read-only worktree sandbox on macOS', { skip: process.platform !== 'darwin' }, async (t) => {
  const { worktreeRoot: wt, cacheRoot } = await fixture(t);
  const result = await run(wt, cacheRoot, nodeCommand, { readOnlyWorktree: true });
  assert.equal(result.execution?.status, 'success');
});

test('preserves preview and execution behavior for trimmed, filtered, overridden and missing inputs', async (t) => {
  const { worktreeRoot: wt, cacheRoot } = await fixture(t);
  const trailingCommand = `${nodeCommand}\n`;
  assert.equal(previewTestCommand({ worktreeRoot: wt, mode: 'unit', spec: { command: trailingCommand } }).command, nodeCommand);
  const [trailing, filtered, overridden] = await Promise.all([
    run(wt, cacheRoot, trailingCommand),
    run(wt, cacheRoot, nodeCommand, { file: script }),
    run(wt, cacheRoot, nodeCommand, { env: { NODE_OPTIONS: '' } }),
  ]);
  assert.equal(trailing.command, nodeCommand);
  assert.equal(trailing.status, 'pass');
  assert.equal(trailing.execution?.status, 'unknown');
  assert.equal(filtered.status, 'pass');
  assert.equal(filtered.execution?.status, 'success');
  assert.equal(overridden.status, 'pass');
  assert.equal(overridden.execution?.status, 'unknown');
  await rm(join(wt, script));
  const missing = await run(wt, cacheRoot, nodeCommand);
  assert.equal(missing.status, 'pass');
  assert.equal(missing.execution?.status, 'unknown');
});

test('keeps untrusted and dry-run commands from launching and reports direct Node failures', async (t) => {
  const { worktreeRoot: wt, cacheRoot } = await fixture(t);
  const untrusted = await run(wt, cacheRoot, nodeCommand, { trustStatus: 'untrusted' });
  assert.equal(untrusted.execution?.status, 'not-run');
  const dryRun = await run(wt, cacheRoot, nodeCommand, { dryRun: true });
  assert.equal(dryRun.execution?.status, 'not-run');
  await writeFile(join(wt, script), "require('node:test')('failure',()=>{throw Error('failed')})");
  const failed = await run(wt, cacheRoot, nodeCommand);
  assert.equal(failed.execution?.status, 'failure');
});

test('executes symlinked pair members through the existing shell behavior', async (t) => {
  const { root, worktreeRoot: wt, cacheRoot } = await fixture(t);
  const scriptPath = join(wt, script);
  const outside = join(root, 'outside.cjs');
  await writeFile(outside, "require('node:test')('arithmetic',()=>{})");
  await rm(scriptPath);
  await symlink(outside, scriptPath);
  const result = await run(wt, cacheRoot, nodeCommand);
  assert.equal(result.status, 'pass');
  assert.equal(result.execution?.status, 'unknown');
});
});
