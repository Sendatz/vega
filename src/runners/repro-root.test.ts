import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, symlinkSync } from 'node:fs';
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import test from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { runReproCommand } from './work.js';

const BASE_SHA = 'a'.repeat(40);

async function scratch(t: test.TestContext): Promise<string> {
  const root = resolveCacheRoot();
  await ensureDir(root);
  const dir = await mkdtemp(join(root, 'svega-repro-root-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function workspaceDigest(path: string): string {
  return createHash('sha256').update(path, 'utf8').digest('hex');
}

const quickExecutor: NonNullable<Parameters<typeof runReproCommand>[0]['executor']> = async () => ({
  exitCode: 0,
  signal: null,
  timedOut: false,
  stdout: Buffer.alloc(0),
  stderr: Buffer.alloc(0),
  durationMs: 1,
});

async function run(cwd: string, scratchRoot: string, executor = quickExecutor) {
  return runReproCommand({
    argv: ['fixture'],
    cwd,
    env: {},
    timeoutMs: 1000,
    scratchRoot,
    baseSha: BASE_SHA,
    isolated: false,
    executor,
  });
}

test('runReproCommand records the canonical root digest for a symlink and its target', async (t) => {
  const dir = await scratch(t);
  const root = join(dir, 'workspace');
  const alias = join(dir, 'alias');
  mkdirSync(root);
  symlinkSync(root, alias);

  const direct = await run(root, join(dir, 'scratch-direct'));
  const linked = await run(alias, join(dir, 'scratch-linked'));
  const expected = workspaceDigest(await realpath(root));

  assert.equal(direct.run.workspaceDigest, expected);
  assert.equal(linked.run.workspaceDigest, expected);
});

test('runReproCommand distinguishes same-basename roots', async (t) => {
  const dir = await scratch(t);
  const first = join(dir, 'first', 'workspace');
  const second = join(dir, 'second', 'workspace');
  mkdirSync(first, { recursive: true });
  mkdirSync(second, { recursive: true });

  const one = await run(first, join(dir, 'scratch-one'));
  const two = await run(second, join(dir, 'scratch-two'));

  assert.equal(basename(first), basename(second));
  assert.equal(one.run.workspaceDigest, workspaceDigest(await realpath(first)));
  assert.equal(two.run.workspaceDigest, workspaceDigest(await realpath(second)));
  assert.notEqual(one.run.workspaceDigest, two.run.workspaceDigest);
});

test('runReproCommand captures the root digest before an executor removes the root', async (t) => {
  const dir = await scratch(t);
  const root = join(dir, 'workspace');
  mkdirSync(root);
  const expected = workspaceDigest(await realpath(root));

  const output = await run(root, join(dir, 'scratch'), async () => {
    await rm(root, { recursive: true });
    return {
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      durationMs: 1,
    };
  });

  assert.equal(output.run.workspaceDigest, expected);
});

test('runReproCommand omits a root digest when an injected executor uses a missing root', async (t) => {
  const dir = await scratch(t);
  const output = await run(join(dir, 'missing'), join(dir, 'scratch'), async () => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: Buffer.alloc(0),
    stderr: Buffer.alloc(0),
    durationMs: 1,
  }));

  assert.equal('workspaceDigest' in output.run, false);
});

test('runReproCommand keeps failed child evidence bytes and adds only a workspace digest', async (t) => {
  const dir = await scratch(t);
  const root = join(dir, 'workspace');
  await mkdir(root);
  const stdout = 'synthetic stdout\n';
  const source = `import assert from 'node:assert/strict'; process.stdout.write(${JSON.stringify(stdout)}); assert.equal(1, 2)`;

  const output = await runReproCommand({
    argv: [process.execPath, '-e', source],
    cwd: root,
    env: process.env,
    timeoutMs: 5_000,
    scratchRoot: join(dir, 'scratch'),
    baseSha: BASE_SHA,
    isolated: false,
  });

  assert.equal(output.run.exitCode, 1);
  assert.equal(output.execution.status, 'failure');
  assert.equal(output.run.workspaceDigest, workspaceDigest(await realpath(root)));
  assert.deepEqual(output.stdout, Buffer.from(stdout));
  assert.match(output.stderr.toString('utf8'), /AssertionError/);
  assert.equal(output.run.stdoutDigest, createHash('sha256').update(output.stdout).digest('hex'));
  assert.equal(output.run.stderrDigest, createHash('sha256').update(output.stderr).digest('hex'));
  assert.deepEqual(Object.keys(output.run).sort(), [
    'baseSha', 'command', 'durationMs', 'exitCode', 'isolated', 'stderrDigest', 'stdoutDigest', 'timedOut', 'workspaceDigest',
  ]);
  assert.equal(JSON.stringify(output.run).includes(root), false);
});
