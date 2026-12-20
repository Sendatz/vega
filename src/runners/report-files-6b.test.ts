import assert from 'node:assert/strict';

import { join } from 'node:path';

import test from 'node:test';

import { workspaceFiles } from './report-files.js';

import { cacheFixture, directoryProof, file } from './report-files.test.fixture.js';

test('a directory larger than the whole budget proves nothing and spends all of it', async (t) => {
  const { root } = await cacheFixture(t);
  for (let index = 0; index < 255; index += 1) file(join(root, `source-${index}.js`));
  assert.equal(directoryProof(root), true);
  file(join(root, 'source-255.js'));
  const files = workspaceFiles({ cwd: root, root });
  assert.equal(files.noMultilineChildren(), false);
  assert.equal(files('source-0.js', false), false);
  assert.equal(files('unknown'), true);
});
