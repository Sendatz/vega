import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ReproProof } from '../types.js';
import { readReproBaseline } from './repro-baseline-report.js';
import { writeReproArtifacts } from './work.js';

function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

test('allows artifacts exactly at the byte limit', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'svega-repro-limit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const artifactsDir = join(dir, 'artifacts');
  const stdout = Buffer.alloc(1024 * 1024, 0x61);
  const stderr = Buffer.alloc(0);
  await writeReproArtifacts(artifactsDir, 1, { stdout, stderr });
  const proof: ReproProof = {
    command: ['node', 'repro.js'],
    exitCode: 3,
    stdoutDigest: digest(stdout),
    stderrDigest: digest(stderr),
    baseSha: 'a'.repeat(40),
    expectation: 'fail',
    isolated: true,
    durationMs: 1,
    ranAt: '2026-01-01T00:00:00.000Z',
  };

  assert.deepEqual(await readReproBaseline(artifactsDir, 1, proof), {
    stdout: 'a'.repeat(1024 * 1024),
    stderr: '',
  });
});
