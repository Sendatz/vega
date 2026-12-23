import assert from 'node:assert/strict';

import { chmodSync, unlinkSync } from 'node:fs';

import { join } from 'node:path';

import test from 'node:test';

import { workspaceFiles } from './report-files.js';

import { cacheFixture, directoryProof, file } from './report-files.test.fixture.js';

test('an unreadable directory proves nothing', { skip: process.getuid === undefined || process.getuid() === 0 }, async (t) => {
  const { root } = await cacheFixture(t);
  file(join(root, 'locked', 'source.js'));
  chmodSync(join(root, 'locked'), 0o000);
  try {
    assert.equal(directoryProof(join(root, 'locked'), root), false);
  } finally {
    chmodSync(join(root, 'locked'), 0o700);
  }
});

test('the directory is read only when asked, and either answer is kept', { skip: process.platform === 'win32' }, async (t) => {
  const { root } = await cacheFixture(t);
  const late = join(root, 'late\n.js');
  const files = workspaceFiles({ cwd: root, root });
  file(join(root, 'source.js'));
  assert.equal(files.noMultilineChildren(), true);
  file(late);
  assert.equal(files.noMultilineChildren(), true);
  const refused = workspaceFiles({ cwd: root, root });
  assert.equal(refused.noMultilineChildren(), false);
  unlinkSync(late);
  assert.equal(refused.noMultilineChildren(), false);
});
