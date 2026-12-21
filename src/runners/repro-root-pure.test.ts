import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync } from 'node:fs';
import { realpath, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import test from 'node:test';
import { runReproCommand } from './work.js';
import { BASE_SHA, scratch, workspaceDigest } from './repro-root.test.fixture.js';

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
