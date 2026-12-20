import assert from 'node:assert/strict';

import { readFileSync, rmSync, writeFileSync } from 'node:fs';

import { join } from 'node:path';

import test from 'node:test';

import { computeDirectorySha256, computeFileSha256 } from './core/pack-sources.js';

import { passingSamples, rule, setup } from './cli-pack-synth.test.fixture.js';

test('pack synth-rule --promote rejects a conflicting rule ID', async (t) => {
  const { synth, write, createPack } = setup(t);
  const pack = createPack('pack', { filePatternChecks: [{ ...rule, reason: 'Different reason' }] });
  const before = pack.read();
  write(passingSamples);

  const result = await synth('--samples', 'samples.json', '--promote', 'pack');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /already exists with a different definition/);
  assert.equal(pack.read(), before);
});

test('pack synth-rule --promote re-pins a registered pack only when it matches its pin', async (t) => {
  const { home, run, synth, write, createPack } = setup(t);
  const pack = createPack('pack');
  const registered = await run('register', pack.dir, '--id', 'team-pack');
  assert.equal(registered.status, 0, registered.stderr);
  write(passingSamples);
  const registry = () => readFileSync(join(home, '.config', 'svega', 'packs.json'), 'utf8');

  writeFileSync(join(pack.dir, 'unreviewed.txt'), 'change');
  const before = pack.read();
  const pinned = registry();
  const drifted = await synth('--samples', 'samples.json', '--promote', 'pack');
  assert.equal(drifted.status, 1);
  assert.match(drifted.stderr, /SHA-256 mismatch/);
  assert.equal(pack.read(), before);
  assert.equal(registry(), pinned);

  rmSync(join(pack.dir, 'unreviewed.txt'));
  const result = await synth('--samples', 'samples.json', '--promote', 'pack');
  assert.equal(result.status, 0, result.stderr);
  const sha256 = await computeDirectorySha256(pack.dir);
  assert.equal(JSON.parse(result.stdout).sha256, sha256);
  assert.match(JSON.parse(result.stdout).notice, /Re-pinned registered pack team-pack/);
  assert.ok(registry().includes(sha256));
});

test('pack synth-rule --promote rejects a drifted standalone manifest registration', async (t) => {
  const { home, run, synth, write, createPack } = setup(t);
  const pack = createPack('pack');
  const registered = await run('register', pack.manifestPath, '--id', 'manifest-pack');
  assert.equal(registered.status, 0, registered.stderr);
  write(passingSamples);
  const registry = () => readFileSync(join(home, '.config', 'svega', 'packs.json'), 'utf8');

  writeFileSync(pack.manifestPath, `${pack.read()}\n`);
  const before = pack.read();
  const pinned = registry();
  const result = await synth('--samples', 'samples.json', '--promote', 'pack');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /SHA-256 mismatch for pack manifest-pack/);
  assert.equal(pack.read(), before);
  assert.equal(registry(), pinned);
});

test('pack synth-rule --promote verifies and re-pins every registration of a pack', async (t) => {
  const { home, run, synth, write, createPack } = setup(t);
  const pack = createPack('pack');
  for (const [source, id] of [[pack.manifestPath, 'manifest-pack'], [pack.dir, 'dir-pack'], [pack.dir, 'dir-alias']] as const) {
    const registered = await run('register', source, '--id', id);
    assert.equal(registered.status, 0, registered.stderr);
  }
  write(passingSamples);
  const registryPath = join(home, '.config', 'svega', 'packs.json');
  const registry = () => readFileSync(registryPath, 'utf8');
  const pins = (): Record<string, string> => Object.fromEntries(
    (JSON.parse(registry()) as { packs: { id: string; sha256: string }[] }).packs.map(({ id, sha256 }) => [id, sha256]),
  );

  writeFileSync(join(pack.dir, 'unreviewed.txt'), 'change');
  const before = pack.read();
  const pinned = registry();
  const drifted = await synth('--samples', 'samples.json', '--promote', 'pack');
  assert.equal(drifted.status, 1);
  assert.match(drifted.stderr, /SHA-256 mismatch for pack dir-pack/);
  assert.equal(pack.read(), before);
  assert.equal(registry(), pinned);

  rmSync(join(pack.dir, 'unreviewed.txt'));
  const result = await synth('--samples', 'samples.json', '--promote', 'pack');
  assert.equal(result.status, 0, result.stderr);
  const directorySha = await computeDirectorySha256(pack.dir);
  assert.deepEqual(pins(), {
    'manifest-pack': await computeFileSha256(pack.manifestPath),
    'dir-pack': directorySha,
    'dir-alias': directorySha,
  });
  const synced = await run('sync');
  assert.equal(synced.status, 0, synced.stderr);
});
