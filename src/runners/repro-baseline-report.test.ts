import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ReproProof } from '../types.js';
import { readReproBaseline } from './repro-baseline-report.js';
import { writeReproArtifacts } from './work.js';

function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function proof(stdout: Uint8Array, stderr: Uint8Array, extra: Partial<ReproProof> = {}): ReproProof {
  return {
    command: ['node', 'repro.js'],
    exitCode: 3,
    stdoutDigest: digest(stdout),
    stderrDigest: digest(stderr),
    baseSha: 'a'.repeat(40),
    expectation: 'fail',
    isolated: true,
    durationMs: 1,
    ranAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  };
}

async function fixture(t: test.TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'svega-repro-baseline-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('reads exact bounded UTF-8 artifacts written by the repro artifact writer', async (t) => {
  const dir = await fixture(t);
  const artifactsDir = join(dir, 'artifacts');
  const stdout = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('line 1\n雪だるま ☃️\n')]);
  const stderr = Buffer.alloc(0);
  await writeReproArtifacts(artifactsDir, 2, { stdout, stderr });

  assert.deepEqual(await readReproBaseline(artifactsDir, 2, proof(stdout, stderr)), {
    stdout: '\uFEFFline 1\n雪だるま ☃️\n',
    stderr: '',
  });
  assert.equal(digest(await readFile(join(artifactsDir, 'repro-2.stdout'))), proof(stdout, stderr).stdoutDigest);
});

test('rejects invalid attempts and non-failing or malformed proofs', async (t) => {
  const dir = await fixture(t);
  const artifactsDir = join(dir, 'artifacts');
  const stdout = Buffer.from('failure');
  const stderr = Buffer.from('');
  await writeReproArtifacts(artifactsDir, 1, { stdout, stderr });
  const valid = proof(stdout, stderr);

  for (const attempt of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(await readReproBaseline(artifactsDir, attempt, valid), undefined);
  }
  assert.equal(await readReproBaseline(artifactsDir, 2, valid), undefined);
  assert.equal(await readReproBaseline(artifactsDir, 1, proof(stdout, stderr, { expectation: 'pass' })), undefined);
  assert.equal(await readReproBaseline(artifactsDir, 1, proof(stdout, stderr, { exitCode: 0 })), undefined);
  assert.equal(await readReproBaseline(artifactsDir, 1, proof(stdout, stderr, { exitCode: Number.MAX_SAFE_INTEGER + 1 })), undefined);
  assert.equal(await readReproBaseline(artifactsDir, 1, proof(stdout, stderr, { stdoutDigest: 'bad' })), undefined);
});

test('rejects absent, mismatched, and swapped artifact output', async (t) => {
  const dir = await fixture(t);
  const artifactsDir = join(dir, 'artifacts');
  const stdout = Buffer.from('stdout');
  const stderr = Buffer.from('stderr');
  await writeReproArtifacts(artifactsDir, 1, { stdout, stderr });
  const valid = proof(stdout, stderr);

  assert.equal(await readReproBaseline(join(dir, 'missing'), 1, valid), undefined);
  assert.equal(await readReproBaseline(artifactsDir, 1, proof(stderr, stdout)), undefined);
  await writeFile(join(artifactsDir, 'repro-1.stdout'), 'changed');
  assert.equal(await readReproBaseline(artifactsDir, 1, valid), undefined);
});

test('rejects oversized and invalid UTF-8 files even with matching digests', async (t) => {
  const dir = await fixture(t);
  const artifactsDir = join(dir, 'artifacts');
  const stdout = Buffer.alloc(1024 * 1024 + 1, 0x61);
  const stderr = Buffer.alloc(0);
  await writeReproArtifacts(artifactsDir, 1, { stdout, stderr });
  assert.equal(await readReproBaseline(artifactsDir, 1, proof(stdout, stderr)), undefined);

  const invalid = Buffer.from([0xff]);
  await writeReproArtifacts(artifactsDir, 2, { stdout: invalid, stderr });
  assert.equal(await readReproBaseline(artifactsDir, 2, proof(invalid, stderr)), undefined);
});

test('allows artifacts exactly at the byte limit', async (t) => {
  const dir = await fixture(t);
  const artifactsDir = join(dir, 'artifacts');
  const stdout = Buffer.alloc(1024 * 1024, 0x61);
  const stderr = Buffer.alloc(0);
  await writeReproArtifacts(artifactsDir, 1, { stdout, stderr });

  assert.deepEqual(await readReproBaseline(artifactsDir, 1, proof(stdout, stderr)), {
    stdout: 'a'.repeat(1024 * 1024),
    stderr: '',
  });
});

test('rejects non-regular paths and symbolic links', async (t) => {
  const dir = await fixture(t);
  const artifactsDir = join(dir, 'artifacts');
  await mkdir(artifactsDir);
  const stdout = Buffer.from('out');
  const stderr = Buffer.from('err');
  const valid = proof(stdout, stderr);
  await mkdir(join(artifactsDir, 'repro-1.stdout'));
  await writeFile(join(artifactsDir, 'repro-1.stderr'), stderr);
  assert.equal(await readReproBaseline(artifactsDir, 1, valid), undefined);

  const linkDir = join(dir, 'links');
  await mkdir(linkDir);
  await writeFile(join(dir, 'target'), stdout);
  await symlink(join(dir, 'target'), join(linkDir, 'repro-1.stdout')).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'EPERM') return;
    throw error;
  });
  if ((await lstat(join(linkDir, 'repro-1.stdout')).catch(() => undefined))?.isSymbolicLink()) {
    await writeFile(join(linkDir, 'repro-1.stderr'), stderr);
    assert.equal(await readReproBaseline(linkDir, 1, valid), undefined);
  }
});
