import assert from 'node:assert/strict';

import { linkSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';

import net from 'node:net';

import { dirname, join } from 'node:path';

import test from 'node:test';

import { passingSamples, setup } from './cli-pack-synth.test.fixture.js';

async function createUnixSocketFile(targetPath: string): Promise<void> {
  const sameDirSock = join(dirname(targetPath), `.sv-s-${process.pid}-${Date.now()}`);
  const useTmp = Buffer.byteLength(sameDirSock) >= 96;
  const tmpDir = useTmp ? mkdtempSync('/tmp/sv-') : undefined;
  const listenPath = tmpDir !== undefined ? join(tmpDir, 's') : sameDirSock;
  const server = net.createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(listenPath, () => resolve());
    });
    linkSync(listenPath, targetPath);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  } finally {
    if (tmpDir !== undefined) rmSync(tmpDir, { recursive: true, force: true });
    else rmSync(sameDirSock, { force: true });
  }
}

test('pack synth-rule --promote rejects a non-regular manifest without reading it', async (t) => {
  const { synth, write, createPack } = setup(t);
  const pack = createPack('pack');
  rmSync(pack.manifestPath);
  if (process.platform === 'win32') mkdirSync(pack.manifestPath);
  else await createUnixSocketFile(pack.manifestPath);
  write(passingSamples);

  const result = await synth('--samples', 'samples.json', '--promote', 'pack');

  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, /must be a regular file/);
});
