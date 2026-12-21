import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  MAX_CAPTURE_BYTES,
  runReproCommand,
  writeReproArtifacts,
  type WorkExecutor,
} from './work.js';

const BASE_SHA = 'a'.repeat(40);
function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

test('runReproCommand captures exit code, uncapped SHA-256 digests, exit 127, timeout, env scrubbing, and dep warnings', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'svega-repro-runner-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const scratchRoot = join(dir, 'scratch');

  const boom = await runReproCommand({
    argv: [process.execPath, '-e', "process.stdout.write('boom\\n'); process.stderr.write('Cannot find module x\\n'); process.exit(3)"],
    cwd: dir,
    env: process.env,
    timeoutMs: 10_000,
    scratchRoot,
    baseSha: BASE_SHA,
    isolated: false,
  });
  assert.equal(boom.run.exitCode, 3);
  assert.equal(boom.run.stdoutDigest, sha256('boom\n'));
  assert.equal(boom.run.stderrDigest, sha256('Cannot find module x\n'));
  assert.equal(boom.missingDependencyWarning, true);

  const artifacts = await writeReproArtifacts(join(dir, 'artifacts'), 1, boom);
  assert.equal(readFileSync(artifacts.stdoutPath, 'utf8'), 'boom\n');
  assert.match(readFileSync(artifacts.stderrPath, 'utf8'), /Cannot find module/);

  const missing = await runReproCommand({
    argv: ['definitely-not-a-command-svega-test'],
    cwd: dir,
    env: process.env,
    timeoutMs: 10_000,
    scratchRoot,
    baseSha: BASE_SHA,
    isolated: false,
  });
  assert.equal(missing.run.exitCode, 127);

  const timedOut = await runReproCommand({
    argv: [process.execPath, '-e', 'setTimeout(() => {}, 5000)'],
    cwd: dir,
    env: process.env,
    timeoutMs: 120,
    scratchRoot,
    baseSha: BASE_SHA,
    isolated: false,
  });
  assert.equal(timedOut.run.timedOut, true);

  const envCheck = await runReproCommand({
    argv: [process.execPath, '-e', 'process.stdout.write(JSON.stringify(process.env))'],
    cwd: dir,
    env: {
      ...process.env,
      SVEGA_SIGNING_KEY: 'secret-1',
      SVEGA_VERIFIER_SIGNING_KEY: 'secret-2',
      SVEGA_ROOT_SIGNING_KEY: 'secret-3',
      SVEGA_VERIFIER_ID: 'v1',
      SVEGA_OWNER_ID: 'o1',
    },
    timeoutMs: 10_000,
    scratchRoot,
    baseSha: BASE_SHA,
    isolated: false,
  });
  const childEnv = JSON.parse(envCheck.stdout.toString('utf8')) as Record<string, string | undefined>;
  assert.equal(childEnv.SVEGA_SIGNING_KEY, undefined);
  assert.equal(childEnv.SVEGA_VERIFIER_SIGNING_KEY, undefined);
  assert.equal(childEnv.SVEGA_ROOT_SIGNING_KEY, undefined);
  assert.equal(childEnv.SVEGA_VERIFIER_ID, undefined);
  assert.equal(childEnv.SVEGA_OWNER_ID, undefined);
  assert.equal(childEnv.TMPDIR, join(scratchRoot, 'tmp'));
  assert.equal(childEnv.XDG_CACHE_HOME, join(scratchRoot, 'cache'));

  const huge = Buffer.alloc(MAX_CAPTURE_BYTES + 4096, 'x');
  const mockExecutor: WorkExecutor = async () => ({
    exitCode: 2,
    signal: null,
    timedOut: false,
    stdout: huge,
    stderr: Buffer.alloc(0),
    durationMs: 5,
  });
  const capped = await runReproCommand({
    argv: ['fake'],
    cwd: dir,
    env: {},
    timeoutMs: 1000,
    scratchRoot,
    baseSha: BASE_SHA,
    isolated: true,
    executor: mockExecutor,
  });
  assert.equal(capped.stdoutTruncated, true);
  assert.equal(capped.run.stdoutDigest, sha256(huge));
  assert.ok(capped.stdout.toString('utf8').endsWith('... [truncated]\n'));
});
