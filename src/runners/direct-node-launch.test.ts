import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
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

test('runs the selected normal or isolated literal Node pair directly', async (context) => {
  const { worktreeRoot, cacheRoot, marker } = await fixture(context);
  const normal = await run(worktreeRoot, cacheRoot, nodeCommand);
  assert.equal(normal.execution?.status, 'success');
  const isolated = await run(worktreeRoot, cacheRoot, 'exit 19', { isolated: true, isolatedCommand: nodeCommand });
  assert.equal(isolated.execution?.status, 'success');
  assert.equal(await readFile(marker, 'utf8'), '11');
  assert.deepEqual(await readdir(cacheRoot), []);
});

test('runs a direct pair under the read-only worktree sandbox on macOS', { skip: process.platform !== 'darwin' }, async (context) => {
  const { worktreeRoot, cacheRoot } = await fixture(context);
  const result = await run(worktreeRoot, cacheRoot, nodeCommand, { readOnlyWorktree: true });
  assert.equal(result.execution?.status, 'success');
});

test('preserves preview and execution behavior for trimmed, filtered, overridden and missing inputs', async (context) => {
  const { worktreeRoot, cacheRoot } = await fixture(context);
  const trailingCommand = `${nodeCommand}\n`;
  assert.equal(previewTestCommand({ worktreeRoot, mode: 'unit', spec: { command: trailingCommand } }).command, nodeCommand);
  const trailing = await run(worktreeRoot, cacheRoot, trailingCommand);
  assert.equal(trailing.command, nodeCommand);
  assert.equal(trailing.status, 'pass');
  assert.equal(trailing.execution?.status, 'unknown');
  const filtered = await run(worktreeRoot, cacheRoot, nodeCommand, { file: script });
  assert.equal(filtered.status, 'pass');
  assert.equal(filtered.execution?.status, 'success');
  const overridden = await run(worktreeRoot, cacheRoot, nodeCommand, { env: { NODE_OPTIONS: '' } });
  assert.equal(overridden.status, 'pass');
  assert.equal(overridden.execution?.status, 'unknown');
  await rm(join(worktreeRoot, script));
  const missing = await run(worktreeRoot, cacheRoot, nodeCommand);
  assert.equal(missing.status, 'pass');
  assert.equal(missing.execution?.status, 'unknown');
});

test('keeps untrusted and dry-run commands from launching and reports direct Node failures', async (context) => {
  const { worktreeRoot, cacheRoot } = await fixture(context);
  const untrusted = await run(worktreeRoot, cacheRoot, nodeCommand, { trustStatus: 'untrusted' });
  assert.equal(untrusted.execution?.status, 'not-run');
  const dryRun = await run(worktreeRoot, cacheRoot, nodeCommand, { dryRun: true });
  assert.equal(dryRun.execution?.status, 'not-run');
  await writeFile(join(worktreeRoot, script), "require('node:test')('failure',()=>{throw Error('failed')})");
  const failed = await run(worktreeRoot, cacheRoot, nodeCommand);
  assert.equal(failed.execution?.status, 'failure');
});

test('executes symlinked pair members through the existing shell behavior', async (context) => {
  const { root, worktreeRoot, cacheRoot } = await fixture(context);
  const scriptPath = join(worktreeRoot, script);
  const outside = join(root, 'outside.cjs');
  await writeFile(outside, "require('node:test')('arithmetic',()=>{})");
  await rm(scriptPath);
  await symlink(outside, scriptPath);
  const result = await run(worktreeRoot, cacheRoot, nodeCommand);
  assert.equal(result.status, 'pass');
  assert.equal(result.execution?.status, 'unknown');
});
