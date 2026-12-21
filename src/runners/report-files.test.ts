import assert from 'node:assert/strict';
import { linkSync, mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { cacheFixture, directoryProof, file } from './report-files.test.fixture.js';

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

test('a special child proves nothing', { skip: process.platform === 'win32' }, async (t) => {
  const { root } = await cacheFixture(t);
  file(join(root, 'source.js'));
  await createUnixSocketFile(join(root, 'pipe'));
  assert.equal(directoryProof(root), false);
});
