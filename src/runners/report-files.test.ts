import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import { cacheFixture, directoryProof, file } from './report-files.test.fixture.js';

test('a special child proves nothing', { skip: process.platform === 'win32' }, async (t) => {
  const { root } = await cacheFixture(t);
  file(join(root, 'source.js'));
  execFileSync('mkfifo', [join(root, 'pipe')]);
  assert.equal(directoryProof(root), false);
});
