import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { workspaceFiles } from './report-files.js';
import { cacheFixture, file } from './report-files.test.fixture.js';

test('the whole listing and its end must fit in the probes the names left unused', async (t) => {
  const { root } = await cacheFixture(t);
  for (let index = 0; index < 5; index += 1) file(join(root, `source-${index}.js`));
  for (const [spent, proven] of [[249, true], [250, true], [251, false], [256, false]] as const) {
    const files = workspaceFiles({ cwd: root, root });
    for (let index = 0; index < spent; index += 1) files(`absent-${index}`);
    assert.equal(files.noMultilineChildren(), proven, `${spent} probes spent`);
  }
});
