import assert from 'node:assert/strict';

import { chmodSync, lstatSync, readFileSync, readlinkSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';

import { join } from 'node:path';

import test from 'node:test';

import { computeFileSha256 } from './core/pack-sources.js';

import { passingSamples, setup } from './cli-pack-synth.test.fixture.js';

test('pack synth-rule --promote rejects a symlinked manifest without touching it', async (t) => {
  const { cwd, home, run, synth, write, createPack } = setup(t);
  const pack = createPack('pack');
  const registered = await run('register', pack.manifestPath, '--id', 'manifest-pack');
  assert.equal(registered.status, 0, registered.stderr);
  const target = join(cwd, 'shared-manifest.json');
  renameSync(pack.manifestPath, target);
  symlinkSync(target, pack.manifestPath);
  write(passingSamples);
  const registryPath = join(home, '.config', 'svega', 'packs.json');
  const before = readFileSync(target, 'utf8');
  const assertRejected = async () => {
    const pinned = readFileSync(registryPath, 'utf8');
    const result = await synth('--samples', 'samples.json', '--promote', 'pack');
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, /is a symbolic link/);
    assert.ok(lstatSync(pack.manifestPath).isSymbolicLink());
    assert.equal(readlinkSync(pack.manifestPath), target);
    assert.equal(readFileSync(target, 'utf8'), before);
    assert.equal(readFileSync(registryPath, 'utf8'), pinned);
  };

  await assertRejected();
  writeFileSync(registryPath, JSON.stringify({ version: 1, packs: [] }));
  await assertRejected();
});

test('pack synth-rule --promote handles a manifest-only registration beside a symlink', async (t) => {
  const { home, run, synth, write, createPack } = setup(t);
  const pack = createPack('pack');
  chmodSync(pack.manifestPath, 0o2644);
  const alias = join(pack.dir, 'current.json');
  symlinkSync('svega-pack.json', alias);
  const registered = await run('register', alias, '--id', 'manifest-pack');
  assert.equal(registered.status, 0, registered.stderr);
  const synced = await run('sync');
  assert.equal(synced.status, 0, synced.stderr);
  write(passingSamples);
  const registryPath = join(home, '.config', 'svega', 'packs.json');
  const before = pack.read();
  const pinned = readFileSync(registryPath, 'utf8');
  const mode = () => lstatSync(pack.manifestPath).mode & 0o7777;
  const originalMode = mode();

  chmodSync(registryPath, 0o400);
  const failed = await synth('--samples', 'samples.json', '--promote', 'pack');
  chmodSync(registryPath, 0o600);
  assert.equal(failed.status, 1, failed.stdout);
  assert.match(failed.stderr, /EACCES|EPERM/);
  assert.equal(pack.read(), before);
  assert.equal(mode(), originalMode);
  assert.equal(readFileSync(registryPath, 'utf8'), pinned);

  for (const notice of [/Pack checksum changed/, /checksum unchanged/]) {
    const result = await synth('--samples', 'samples.json', '--promote', 'pack');
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.match(output.notice, notice);
    assert.equal(output.sha256, await computeFileSha256(pack.manifestPath));
    const resynced = await run('sync');
    assert.equal(resynced.status, 0, resynced.stderr);
  }
});

test('pack synth-rule --promote tolerates a sibling symlink only for a manifest-only registration', async (t) => {
  const { run, synth, write, createPack } = setup(t);
  const pack = createPack('pack');
  chmodSync(pack.manifestPath, 0o640);
  const expectedMode = lstatSync(pack.manifestPath).mode & 0o7777;
  symlinkSync('svega-pack.json', join(pack.dir, 'current.json'));
  write(passingSamples);
  const before = pack.read();

  const unregistered = await synth('--samples', 'samples.json', '--promote', 'pack');
  assert.equal(unregistered.status, 1, unregistered.stdout);
  assert.match(unregistered.stderr, /Unsupported pack entry/);
  assert.equal(pack.read(), before);
  assert.equal(lstatSync(pack.manifestPath).mode & 0o7777, expectedMode);

  const registered = await run('register', pack.manifestPath, '--id', 'manifest-pack');
  assert.equal(registered.status, 0, registered.stderr);
  const result = await synth('--samples', 'samples.json', '--promote', 'pack');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).sha256, await computeFileSha256(pack.manifestPath));
});
