import assert from 'node:assert/strict';
import { mkdir, open, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { bundlePolicyPack, computeFileSha256, resolvePackSource } from './pack-sources.js';
import { buildPackageTarGz, disposableDir, manifest } from './policy-pack-guard.test.fixture.js';

test('restores a prior tarball when the sidecar cannot be published', async (t) => {
  const dir = await disposableDir(t);
  const local = join(dir, 'source');
  await mkdir(local);
  const source = join(local, 'svega-pack.json');
  await writeFile(source, JSON.stringify(manifest));
  const output = join(dir, 'release.tgz');
  const { sha256, checksumPath } = await bundlePolicyPack(local, output);
  await rm(checksumPath);
  await mkdir(checksumPath);
  await writeFile(source, JSON.stringify({ ...manifest, name: 'Second version' }));
  await assert.rejects(bundlePolicyPack(local, output));
  assert.equal(await computeFileSha256(output), sha256);
  await assert.rejects(open(output + '.lock'), { code: 'ENOENT' });
});

test('resolves a local archive with its exact tarball SHA-256 pin', async (t) => {
  const dir = await disposableDir(t);
  const local = join(dir, 'source');
  await mkdir(local);
  await writeFile(join(local, 'svega-pack.json'), JSON.stringify(manifest));
  const output = join(dir, 'release.tgz');
  const { sha256 } = await bundlePolicyPack(local, output);
  const options = { cachePacksDir: join(dir, 'cache') };
  const registration = { id: 'release', source: 'file:' + output, sha256, addedAt: '2026-12-04' };
  const actual = await resolvePackSource(registration, options);
  assert.deepEqual(actual.manifest, manifest);
  assert.equal(actual.sha256, sha256);
  await assert.rejects(resolvePackSource({ ...registration, sha256: '0'.repeat(64) }, options), /SHA-256 mismatch/i);
});

test('resolves npm tarballs without enabling lifecycle scripts', async (t) => {
  const dir = await disposableDir(t);
  const tgz = join(dir, 'example.tgz');
  await writeFile(tgz, buildPackageTarGz({ 'package/svega-pack.json': JSON.stringify(manifest) }));
  const spec = '@example/release@1.0.0';
  const actual = await resolvePackSource({ id: 'release', source: 'npm:' + spec,
    sha256: await computeFileSha256(tgz), addedAt: '2026-12-04' }, {
    cachePacksDir: join(dir, 'cache'),
    executor: async (command, args, { cwd }) => {
      assert.equal(command, 'npm');
      assert.equal(args[0], 'pack');
      assert.ok(args.includes('--ignore-scripts'));
      assert.deepEqual(args.slice(-2), ['--', spec]);
      await writeFile(join(cwd, 'example-release-1.0.0.tgz'), await readFile(tgz));
    },
  });
  assert.deepEqual(actual.manifest, manifest);
});
