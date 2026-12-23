import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { measureBuild } from './build-identity.js';
import { inspectRuntimeIdentity } from './runtime-identity.js';

const source = { sourceSha: 'a'.repeat(40), dirty: false } as const;
const fixture = async (): Promise<string> => {
  const cache = process.env.SVEGA_CACHE_DIR ?? join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'svega');
  await mkdir(cache, { recursive: true });
  const root = await mkdtemp(join(cache, 'runtime-identity-'));
  await writeFile(join(root, 'package.json'), JSON.stringify({ version: '1.2.3' }));
  await mkdir(join(root, 'bin'));
  await mkdir(join(root, 'dist'));
  await writeFile(join(root, 'bin', 'svega'), '#!/usr/bin/env node\n');
  await writeFile(join(root, 'dist', 'cli.js'), 'export {};');
  return root;
};
const installManifest = async (root: string): Promise<void> => {
  await writeFile(join(root, 'dist', 'build-identity.json'), JSON.stringify(await measureBuild(root, source)));
};
const cleanup = async (root: string): Promise<void> => rm(root, { recursive: true, force: true });

test('matches a clean build through symlinked package root and launch path', async () => {
  const root = await fixture();
  const parent = join(root, '..');
  const packageLink = join(parent, `runtime-package-${process.pid}`);
  const launchLink = join(parent, `runtime-launch-${process.pid}`);
  try {
    await installManifest(root);
    await symlink(root, packageLink);
    await symlink(join(root, 'bin', 'svega'), launchLink);
    const result = await inspectRuntimeIdentity(packageLink, launchLink);
    assert.equal(result.status, 'matches');
    assert.equal(result.entryRealpath, join(root, 'bin', 'svega'));
    assert.deepEqual(result.build, await measureBuild(root, source));
  } finally {
    await rm(packageLink, { force: true });
    await rm(launchLink, { force: true });
    await cleanup(root);
  }
});

test('matches dist cli entry and accepts unknown Git metadata', async () => {
  const root = await fixture();
  try {
    await writeFile(join(root, 'dist', 'build-identity.json'), JSON.stringify(await measureBuild(root, { sourceSha: null, dirty: null })));
    const result = await inspectRuntimeIdentity(root, join(root, 'dist', 'cli.js'));
    assert.equal(result.status, 'matches');
    assert.deepEqual(result.build?.sourceSha, null);
    assert.deepEqual(result.build?.dirty, null);
  } finally {
    await cleanup(root);
  }
});

test('checks valid source identity and build ID fields instead of trusting version alone', async () => {
  const root = await fixture();
  try {
    const sourceVariant = { sourceSha: 'b'.repeat(64), dirty: true } as const;
    const build = await measureBuild(root, sourceVariant);
    await writeFile(join(root, 'dist', 'build-identity.json'), JSON.stringify(build));
    const result = await inspectRuntimeIdentity(root, join(root, 'bin', 'svega'));
    assert.equal(result.status, 'matches');
    assert.deepEqual(result.build, build);
    await writeFile(join(root, 'dist', 'build-identity.json'), JSON.stringify({ ...build, buildId: 'c'.repeat(64) }));
    const mismatch = await inspectRuntimeIdentity(root, join(root, 'bin', 'svega'));
    assert.equal(mismatch.status, 'mismatch');
    assert.equal(mismatch.build, null);
  } finally {
    await cleanup(root);
  }
});

test('detects changed module bytes under a copied valid manifest', async () => {
  const root = await fixture();
  try {
    await installManifest(root);
    await writeFile(join(root, 'dist', 'cli.js'), 'modified');
    const result = await inspectRuntimeIdentity(root, join(root, 'dist', 'cli.js'));
    assert.equal(result.status, 'mismatch');
    assert.equal(result.build, null);
  } finally {
    await cleanup(root);
  }
});

test('rejects an entry outside the supported package entry points', async () => {
  const root = await fixture();
  try {
    await installManifest(root);
    await writeFile(join(root, 'other.js'), '');
    const result = await inspectRuntimeIdentity(root, join(root, 'other.js'));
    assert.equal(result.status, 'invalid');
    assert.equal(result.build, null);
  } finally {
    await cleanup(root);
  }
});

test('distinguishes a missing manifest from invalid JSON and unknown fields', async () => {
  const root = await fixture();
  try {
    assert.equal((await inspectRuntimeIdentity(root, join(root, 'bin', 'svega'))).status, 'missing');
    const path = join(root, 'dist', 'build-identity.json');
    await writeFile(path, 'x'.repeat(16 * 1024 + 1));
    assert.equal((await inspectRuntimeIdentity(root, join(root, 'bin', 'svega'))).status, 'invalid');
    await writeFile(path, '{');
    assert.equal((await inspectRuntimeIdentity(root, join(root, 'bin', 'svega'))).status, 'invalid');
    await installManifest(root);
    const manifest = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    const reordered = Object.fromEntries(Object.entries(manifest).reverse());
    await writeFile(path, JSON.stringify(reordered));
    assert.equal((await inspectRuntimeIdentity(root, join(root, 'bin', 'svega'))).status, 'matches');
    manifest.extra = 'no';
    await writeFile(path, JSON.stringify(manifest));
    assert.equal((await inspectRuntimeIdentity(root, join(root, 'bin', 'svega'))).status, 'invalid');
  } finally {
    await cleanup(root);
  }
});

test('rejects malformed identities, unsafe numbers, and inconsistent Git metadata', async () => {
  const root = await fixture();
  try {
    await installManifest(root);
    const path = join(root, 'dist', 'build-identity.json');
    const original = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    for (const change of [
      { ...original, buildId: 'A'.repeat(64) },
      { ...original, modulesSha256: '0'.repeat(63) },
      { ...original, moduleCount: Number.MAX_SAFE_INTEGER + 1 },
      { ...original, sourceSha: null },
      { ...original, sourceSha: 'a'.repeat(40), dirty: null },
    ]) {
      await writeFile(path, JSON.stringify(change));
      assert.equal((await inspectRuntimeIdentity(root, join(root, 'bin', 'svega'))).status, 'invalid');
    }
  } finally {
    await cleanup(root);
  }
});

test('rejects all-zero source identities even when their lengths look valid', async () => {
  const root = await fixture();
  try {
    const path = join(root, 'dist', 'build-identity.json');
    for (const length of [40, 64]) {
      const build = await measureBuild(root, { sourceSha: 'a'.repeat(length), dirty: false });
      await writeFile(path, JSON.stringify({ ...build, sourceSha: '0'.repeat(length) }));
      const result = await inspectRuntimeIdentity(root, join(root, 'bin', 'svega'));
      assert.equal(result.status, 'invalid');
      assert.equal(result.build, null);
    }
  } finally {
    await cleanup(root);
  }
});

test('rejects package manifests symlinked to an identical version outside the package', async () => {
  const root = await fixture();
  const outside = await mkdtemp(join(root, '..', 'runtime-package-metadata-'));
  try {
    await writeFile(join(outside, 'package.json'), JSON.stringify({ version: '1.2.3' }));
    await rm(join(root, 'package.json'));
    await symlink(join(outside, 'package.json'), join(root, 'package.json'));
    await installManifest(root);
    const result = await inspectRuntimeIdentity(root, join(root, 'bin', 'svega'));
    assert.equal(result.status, 'invalid');
    assert.equal(result.build, null);
  } finally {
    await cleanup(root);
    await cleanup(outside);
  }
});

test('rejects symlink escapes for entries, dist, internal modules, and manifest', async () => {
  const root = await fixture();
  const outside = await fixture();
  try {
    await installManifest(root);
    const escapedEntry = join(root, 'outside-entry.js');
    await symlink(join(outside, 'dist', 'cli.js'), escapedEntry);
    assert.equal((await inspectRuntimeIdentity(root, escapedEntry)).status, 'invalid');
    await rm(escapedEntry);
    const module = join(root, 'dist', 'linked.js');
    await symlink(join(outside, 'dist', 'cli.js'), module);
    assert.equal((await inspectRuntimeIdentity(root, join(root, 'bin', 'svega'))).status, 'invalid');
    await rm(module);
    const manifest = join(root, 'dist', 'build-identity.json');
    const saved = await readFile(manifest);
    await rm(manifest);
    await symlink(join(outside, 'package.json'), manifest);
    assert.equal((await inspectRuntimeIdentity(root, join(root, 'bin', 'svega'))).status, 'invalid');
    await rm(manifest);
    await writeFile(manifest, saved);
    await rm(join(root, 'bin'), { recursive: true });
    await symlink(join(outside, 'bin'), join(root, 'bin'));
    assert.equal((await inspectRuntimeIdentity(root, join(root, 'dist', 'cli.js'))).status, 'invalid');
    await rm(join(root, 'bin'));
    await mkdir(join(root, 'bin'));
    await writeFile(join(root, 'bin', 'svega'), '#!/usr/bin/env node\n');
    await rm(join(root, 'dist'), { recursive: true });
    await symlink(join(outside, 'dist'), join(root, 'dist'));
    assert.equal((await inspectRuntimeIdentity(root, join(root, 'bin', 'svega'))).status, 'invalid');
  } finally {
    await cleanup(root);
    await cleanup(outside);
  }
});

test('returns unavailable for unreadable manifest and preserves missing entry as invalid', { skip: process.platform === 'win32' }, async () => {
  const root = await fixture();
  try {
    await installManifest(root);
    const manifest = join(root, 'dist', 'build-identity.json');
    await chmod(manifest, 0);
    assert.equal((await inspectRuntimeIdentity(root, join(root, 'bin', 'svega'))).status, 'unavailable');
    await chmod(manifest, 0o600);
    assert.equal((await inspectRuntimeIdentity(root, join(root, 'missing'))).status, 'invalid');
  } finally {
    await cleanup(root);
  }
});
