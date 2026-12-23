import assert from 'node:assert/strict';

import { join } from 'node:path';

import test from 'node:test';

import { workspaceFiles } from './report-files.js';

import { cacheFixture, file } from './report-files.test.fixture.js';

test('directory reads count against later names and keep earlier answers', async (t) => {
  const { root } = await cacheFixture(t);
  for (let index = 0; index < 5; index += 1) file(join(root, `source-${index}.js`));
  const files = workspaceFiles({ cwd: root, root });
  assert.equal(files('source-0.js'), true);
  assert.equal(files.noMultilineChildren(), true);
  for (let index = 0; index < 249; index += 1) assert.equal(files(`absent-${index}`), false);
  assert.equal(files('source-1.js', false), false);
  assert.equal(files('unknown'), true);
  assert.equal(files('source-0.js', false), true);
  assert.equal(files('absent-0'), false);
  assert.equal(files.noMultilineChildren(), true);
});

test('the reads of a refused directory are charged too', { skip: process.platform === 'win32' }, async (t) => {
  const { root } = await cacheFixture(t);
  file(join(root, 'only\n.js'));
  const files = workspaceFiles({ cwd: root, root });
  assert.equal(files.noMultilineChildren(), false);
  for (let index = 0; index < 255; index += 1) assert.equal(files(`absent-${index}`), false);
  assert.equal(files('unknown'), true);
});
