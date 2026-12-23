import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { namesReportedFile, workspaceFiles } from './report-files.js';
import { cacheFixture, file } from './report-files.test.fixture.js';

test('every spelling of a printed name draws on the shared probe budget and the caller fallback', { skip: process.platform === 'win32' }, async (t) => {
  const { root } = await cacheFixture(t);
  file(join(root, 'literal-\\n.js'));
  file(join(root, 'late-\\t-\t.js'));
  for (const fallback of [true, false]) {
    const namesFile = workspaceFiles({ cwd: root, root });
    for (let index = 0; index < 254; index += 1) namesFile(`absent-${index}`);
    assert.equal(namesReportedFile(namesFile, 'late-\\t-\\t.js', fallback), fallback);
    assert.equal(namesReportedFile(namesFile, 'literal-\\n.js', false), false);
  }

  const lastProbe = workspaceFiles({ cwd: root, root });
  for (let index = 0; index < 255; index += 1) lastProbe(`absent-${index}`);
  assert.equal(namesReportedFile(lastProbe, 'literal-\\n.js', false), true);

  const shared = workspaceFiles({ cwd: root, root });
  assert.equal(namesReportedFile(shared, '\\n'.repeat(8), false), false);
  assert.equal(shared('literal-\\n.js', false), false);
});
