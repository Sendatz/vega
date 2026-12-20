import { createHash } from 'node:crypto';

import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, writeFile } from 'node:fs/promises';

import { dirname, join, relative } from 'node:path';

import type { TestContext } from 'node:test';

import { ensureDir, resolveCacheRoot } from '../core/cache.js';

import type { PlannedFeature } from '../core/feature-plan.js';

import type { FeatureDriverEvidence } from './driver-evidence.js';

export const posixOnly = { skip: process.platform === 'win32' };

export const command = 'node exercise.mjs';

export const stdoutSha256 = 'a'.repeat(64);

export const stderrSha256 = 'b'.repeat(64);

export const rawBytes = Buffer.from([0xff, 0xfe, 0x00, 0x0d, 0x0a, 0x80]);

export const origin = { packId: 'fixture', scope: 'org' } as const;

export const planned: PlannedFeature = {
  entry: { id: 'checkout', driverId: 'web', scenario: 'guest', coveredFiles: ['src/**'], required: true, origin },
  driver: { id: 'web', kind: 'web', exercise: command, origin },
  requirement: { featureId: 'checkout', driverId: 'web', scenario: 'guest', expected: '{"a":1,"b":2}', command },
};

export function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export async function fixtureRoot(t: TestContext): Promise<string> {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(cacheRoot, 'driver-record-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

export async function put(root: string, path: string, bytes: Uint8Array): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), bytes);
}

export interface Fixture {
  readonly root: string;
  readonly workdir: string;
  readonly evidence: FeatureDriverEvidence;
}

export async function fixture(t: TestContext): Promise<Fixture> {
  const root = await fixtureRoot(t);
  const workdir = join(root, 'feature run');
  await put(workdir, 'evidence/observed.json', Buffer.from('{"b":2,"a":1}'));
  await put(workdir, 'evidence/shots/raw.bin', rawBytes);
  const evidence: FeatureDriverEvidence = {
    featureId: 'checkout',
    required: true,
    scenario: 'guest',
    driverId: 'web',
    status: 'pass',
    reasons: [],
    observed: { b: 2, a: 1 },
    workdir,
    steps: { exercise: { command, exitCode: 0, timedOut: false, stdoutSha256, stderrSha256 } },
    artifacts: [{ path: 'shots/raw.bin', sha256: sha256(rawBytes) }],
  };
  return { root, workdir, evidence };
}

export function withArtifact(evidence: FeatureDriverEvidence, path: string, bytes: Uint8Array = rawBytes): FeatureDriverEvidence {
  return { ...evidence, artifacts: [{ path, sha256: sha256(bytes) }] };
}

export function withExercise(
  evidence: FeatureDriverEvidence, fields: Partial<NonNullable<FeatureDriverEvidence['steps']['exercise']>>,
): FeatureDriverEvidence {
  const exercise = { command, exitCode: 0, timedOut: false, stdoutSha256, stderrSha256, ...fields };
  return { ...evidence, steps: { exercise } };
}

export async function snapshot(root: string): Promise<readonly string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return Promise.all(entries.map(async (entry) => {
    const path = join(entry.parentPath, entry.name);
    const { mode, mtimeMs } = await lstat(path);
    const content = entry.isFile() ? sha256(await readFile(path)) : entry.isSymbolicLink() ? await readlink(path) : '';
    return `${relative(root, path)} ${mode} ${mtimeMs} ${content}`;
  })).then((lines) => lines.sort());
}
