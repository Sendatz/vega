import assert from 'node:assert/strict';

import { spawnSync } from 'node:child_process';

import { mkdirSync, rmSync } from 'node:fs';

import test from 'node:test';

import { passingSamples, setup } from './cli-pack-synth.test.fixture.js';

test('pack synth-rule --promote rejects a non-regular manifest without reading it', async (t) => {
  const { synth, write, createPack } = setup(t);
  const pack = createPack('pack');
  rmSync(pack.manifestPath);
  if (process.platform === 'win32') mkdirSync(pack.manifestPath);
  else assert.equal(spawnSync('mkfifo', [pack.manifestPath]).status, 0);
  write(passingSamples);

  const result = await synth('--samples', 'samples.json', '--promote', 'pack');

  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, /must be a regular file/);
});
