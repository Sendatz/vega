import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { resolveCacheRoot } from '../core/cache.js';
import { matchRecordedFailure } from './repro-node-match.js';
import { banner, bug, jest, stable, suite, treeSpec, treeTap } from './repro-npm.test.fixture.js';
import { writeReproArtifacts } from './work.js';

interface Streams { readonly stdout: string | Buffer; readonly stderr?: string }

const cache = resolveCacheRoot();
mkdirSync(cache, { recursive: true, mode: 0o700 });
const cwd = realpathSync(mkdtempSync(join(cache, 'svega-npm-transition-')));
test.after(() => rmSync(cwd, { recursive: true, force: true }));

const digest = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const failedSetup: Streams = { stdout: '\n> fixture@1.0.0 pretest\n> node setup.mjs\n\n', stderr: 'setup failed\n' };
const failedLauncher: Streams = { stdout: '', stderr: 'launcher failed\n' };
const jestBanner = '\n> fixture@1.0.0 test\n> jest\n\n';
const withInvalidByte = (text: string) => Buffer.concat([Buffer.from(text), Buffer.from([0xff])]);
let attempt = 0;

async function match(before: Streams, after: Streams) {
  attempt += 1;
  const shared = { command: ['npm', 'test'], baseSha: 'a'.repeat(40), isolated: false, durationMs: 1, workspaceDigest: digest(cwd) };
  const red = { stdout: Buffer.from(before.stdout), stderr: Buffer.from(before.stderr ?? '') };
  const green = { stdout: Buffer.from(after.stdout), stderr: Buffer.from(after.stderr ?? '') };
  const artifactsDir = join(cwd, 'artifacts');
  await writeReproArtifacts(artifactsDir, attempt, red);
  return matchRecordedFailure({
    recorded: {
      ...shared, exitCode: 1, expectation: 'fail', ranAt: '2026-01-01T00:00:00.000Z',
      stdoutDigest: digest(red.stdout), stderrDigest: digest(red.stderr),
    },
    artifactsDir,
    attempt,
    cwd,
    rerun: {
      ...green, stdoutTruncated: false, stderrTruncated: false, missingDependencyWarning: false, execution: { status: 'success' },
      run: { ...shared, exitCode: 0, timedOut: false, stdoutDigest: digest(green.stdout), stderrDigest: digest(green.stderr) },
    },
  });
}

test('a Node report that first appears on the npm rerun proves nothing', async () => {
  for (const before of [failedSetup, failedLauncher, { stdout: jestBanner + jest(1) }]) {
    for (const report of [treeTap, treeSpec]) {
      const unrelated = report([stable]);
      for (const after of [
        { stdout: banner + unrelated },
        { stdout: unrelated },
        { stdout: '', stderr: unrelated },
        { stdout: banner + report([bug('pass'), stable]) },
        { stdout: withInvalidByte(banner + unrelated) },
      ]) assert.equal(await match(before, after), false);
    }
    assert.equal(await match(before, { stdout: banner }), false);
  }
});

test('npm pairs without Node evidence stay not Node', async () => {
  for (const before of [failedSetup, failedLauncher, { stdout: jestBanner + jest(1) }]) {
    for (const after of [
      { stdout: '' },
      { stdout: jestBanner + jest(0) },
      { stdout: jestBanner, stderr: jest(0) },
      { stdout: withInvalidByte(jestBanner + jest(0)) },
    ]) assert.equal(await match(before, after), 'not-node');
  }
});

test('npm Node pairs still pass only when the recorded failure passes', async () => {
  for (const report of [treeTap, treeSpec]) {
    const before = { stdout: banner + report([suite('unit', bug('fail'), stable)]) };
    assert.equal(await match(before, { stdout: banner + report([suite('unit', bug('pass'), stable)]) }), true);
    assert.equal(await match(before, { stdout: banner + report([suite('unit', stable)]) }), false);
  }
});
