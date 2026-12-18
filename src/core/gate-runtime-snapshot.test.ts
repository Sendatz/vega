import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import type { GateRuntimeReceipt } from '../types.js';
import { measureBuild } from './build-identity.js';
import { resolveCacheRoot } from './cache.js';
import { BUNDLED_SKILLS } from './skill-ecosystem.js';
import { buildGateRuntimeReceipt, captureGateRuntime } from './gate-runtime-snapshot.js';

const source = { sourceSha: 'a'.repeat(40), dirty: false } as const;
const digest = 'b'.repeat(64);
const context = {
  baseSha: '1'.repeat(40),
  headSha: '2'.repeat(40),
  policyHash: digest,
  checkPolicyHash: 'c'.repeat(64),
} as const;

const cacheRoot = resolveCacheRoot();

async function makeScratch(): Promise<string> {
  await mkdir(cacheRoot, { recursive: true });
  return mkdtemp(join(cacheRoot, 'gate-runtime-snapshot-'));
}

async function makePackage(root: string): Promise<void> {
  await mkdir(join(root, 'bin'), { recursive: true });
  await mkdir(join(root, 'dist'), { recursive: true });
  await writeFile(join(root, 'package.json'), JSON.stringify({ version: '1.2.3' }));
  await writeFile(join(root, 'bin', 'svega'), '#!/usr/bin/env node\n');
  await writeFile(join(root, 'dist', 'cli.js'), 'export {};');
  for (const skill of BUNDLED_SKILLS) {
    const skillRoot = join(root, 'skills', skill);
    await mkdir(skillRoot, { recursive: true });
    await writeFile(join(skillRoot, 'SKILL.md'), `# ${skill}\n`);
  }
}

async function installBuildManifest(root: string): Promise<void> {
  const manifest = await measureBuild(root, source);
  await writeFile(join(root, 'dist', 'build-identity.json'), JSON.stringify(manifest));
}

async function clean(root: string): Promise<void> {
  await rm(root, { recursive: true, force: true });
}

type MatchingSnapshot = {
  readonly cli: GateRuntimeReceipt['cli'];
  readonly bundledSkills: NonNullable<GateRuntimeReceipt['bundledSkills']>;
};

function matchedReceipt(): MatchingSnapshot {
  return {
    cli: { status: 'matches', entry: 'bin/svega', buildId: '8'.repeat(64), modulesSha256: 'd'.repeat(64) },
    bundledSkills: { sha256: 'e'.repeat(64), files: 1 },
  };
}

test('captures a matching package entry and hides its absolute path', async () => {
  const scratch = await makeScratch();
  const root = join(scratch, 'pkg');
  try {
    await makePackage(root);
    await installBuildManifest(root);
    const snapshot = await captureGateRuntime(root, join(root, 'bin', 'svega'));
    assert.equal(snapshot.cli.status, 'matches');
    assert.deepEqual(snapshot.cli, {
      status: 'matches',
      entry: 'bin/svega',
      buildId: (await measureBuild(root, source)).buildId,
      modulesSha256: (await measureBuild(root, source)).modulesSha256,
    });
    assert.deepEqual(snapshot.bundledSkills, { sha256: snapshot.bundledSkills?.sha256, files: BUNDLED_SKILLS.length });
    assert.equal(JSON.stringify(snapshot).includes(await realpath(root)), false);
  } finally {
    await clean(scratch);
  }
});

test('rejects identical version strings as build identities in both snapshots', () => {
  const snapshot = matchedReceipt();
  const invalidSnapshot = {
    cli: { ...snapshot.cli, buildId: '1.2.3' },
    bundledSkills: snapshot.bundledSkills,
  };
  assert.throws(() => buildGateRuntimeReceipt(context, invalidSnapshot, invalidSnapshot), /invalid/i);
});

test('detects changed bytes under an unchanged A03 build manifest with the same version', async () => {
  const scratch = await makeScratch();
  const first = join(scratch, 'first');
  const second = join(scratch, 'second');
  try {
    await makePackage(first);
    await makePackage(second);
    await installBuildManifest(first);
    await installBuildManifest(second);
    const before = await captureGateRuntime(first, join(first, 'dist', 'cli.js'));
    await writeFile(join(second, 'dist', 'cli.js'), 'changed bytes');
    await writeFile(join(second, 'dist', 'build-identity.json'), await readFile(join(first, 'dist', 'build-identity.json')));
    const after = await captureGateRuntime(second, join(second, 'dist', 'cli.js'));
    assert.equal(before.cli.status, 'matches');
    assert.equal(after.cli.status, 'mismatch');
    assert.deepEqual(buildGateRuntimeReceipt(context, before, after).cli, { status: 'changed' });
  } finally {
    await clean(scratch);
  }
});

test('preserves runtime measurement statuses and uses the provided entry file', async () => {
  const scratch = await makeScratch();
  const root = join(scratch, 'pkg');
  try {
    await makePackage(root);
    await installBuildManifest(root);
    const alias = join(scratch, 'launch');
    await symlink(join(root, 'bin', 'svega'), alias);
    assert.deepEqual((await captureGateRuntime(root, alias)).cli, {
      status: 'matches',
      entry: 'bin/svega',
      buildId: (await measureBuild(root, source)).buildId,
      modulesSha256: (await measureBuild(root, source)).modulesSha256,
    });
    assert.deepEqual((await captureGateRuntime(root, join(root, 'missing'))).cli, { status: 'invalid' });
    assert.deepEqual((await captureGateRuntime(root, undefined)).cli, { status: 'unavailable' });
  } finally {
    await clean(scratch);
  }
});

test('reports a missing manifest and rejects an invalid source identity', async () => {
  const scratch = await makeScratch();
  const root = join(scratch, 'pkg');
  try {
    await makePackage(root);
    assert.deepEqual((await captureGateRuntime(root, join(root, 'bin', 'svega'))).cli, { status: 'missing' });
    const manifest = await measureBuild(root, source);
    await writeFile(join(root, 'dist', 'build-identity.json'), JSON.stringify({ ...manifest, sourceSha: 'invalid' }));
    assert.deepEqual((await captureGateRuntime(root, join(root, 'bin', 'svega'))).cli, { status: 'invalid' });
  } finally {
    await clean(scratch);
  }
});

test('drops bundled skills when one measured skill changes or the bundle is absent', async () => {
  const scratch = await makeScratch();
  const root = join(scratch, 'pkg');
  try {
    await makePackage(root);
    await installBuildManifest(root);
    const before = await captureGateRuntime(root, join(root, 'bin', 'svega'));
    const skill = BUNDLED_SKILLS[0];
    assert.ok(skill);
    await writeFile(join(root, 'skills', skill, 'SKILL.md'), '# changed skill\n');
    const after = await captureGateRuntime(root, join(root, 'bin', 'svega'));
    assert.equal(buildGateRuntimeReceipt(context, before, after).bundledSkills, null);
    await rm(join(root, 'skills'), { recursive: true });
    assert.equal((await captureGateRuntime(root, join(root, 'bin', 'svega'))).bundledSkills, null);
  } finally {
    await clean(scratch);
  }
});

test('changes a CLI identity when an otherwise matching build differs', () => {
  const snapshot = matchedReceipt();
  const before = { cli: snapshot.cli, bundledSkills: snapshot.bundledSkills };
  const after = { cli: { ...snapshot.cli, modulesSha256: 'f'.repeat(64) }, bundledSkills: snapshot.bundledSkills };
  assert.deepEqual(buildGateRuntimeReceipt(context, before, after).cli, { status: 'changed' });
});

test('retains skills only when both measured hashes and file counts match', () => {
  const snapshot = matchedReceipt();
  const before = { cli: snapshot.cli, bundledSkills: snapshot.bundledSkills };
  assert.deepEqual(buildGateRuntimeReceipt(context, before, before).bundledSkills, snapshot.bundledSkills);
  assert.equal(buildGateRuntimeReceipt(context, before, {
    cli: snapshot.cli,
    bundledSkills: { ...snapshot.bundledSkills, sha256: 'f'.repeat(64) },
  }).bundledSkills, null);
  assert.equal(buildGateRuntimeReceipt(context, before, { cli: snapshot.cli, bundledSkills: null }).bundledSkills, null);
});

test('retains mismatched policy digests and emits the exact validated schema', () => {
  const snapshot = matchedReceipt();
  const before = { cli: snapshot.cli, bundledSkills: snapshot.bundledSkills };
  const receipt = buildGateRuntimeReceipt(context, before, before);
  assert.deepEqual(receipt, { schemaVersion: 1, ...context, ...snapshot });
  assert.equal(Object.keys(receipt).length, 7);
  assert.throws(() => buildGateRuntimeReceipt({ ...context, policyHash: 'bad' }, before, before), /invalid/i);
});

test('does not leak unexpected snapshot properties into the receipt', () => {
  const snapshot = matchedReceipt();
  const before = {
    cli: { ...snapshot.cli, path: '/private/package/bin/svega' },
    bundledSkills: { ...snapshot.bundledSkills, privatePath: '/private/package/skills' },
  } as unknown as { readonly cli: typeof snapshot.cli; readonly bundledSkills: typeof snapshot.bundledSkills };
  const receipt = buildGateRuntimeReceipt(context, before, before);
  assert.deepEqual(receipt.cli, snapshot.cli);
  assert.deepEqual(receipt.bundledSkills, snapshot.bundledSkills);
});
