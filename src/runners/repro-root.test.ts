import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { runReproCommand } from './work.js';
import { BASE_SHA, scratch, workspaceDigest } from './repro-root.test.fixture.js';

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
    executor: async () => ({
      exitCode: 1,
      signal: null,
      timedOut: false,
      stdout: Buffer.from(stdout),
      stderr: Buffer.from('AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:\n\n1 !== 2\n'),
      durationMs: 1,
    }),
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
