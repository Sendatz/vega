import assert from 'node:assert/strict';

import { mkdirSync, realpathSync, symlinkSync } from 'node:fs';

import { join } from 'node:path';

import test from 'node:test';

import { namesReportedFile, workspaceFiles } from './report-files.js';

import { file, fixture } from './report-files.test.fixture.js';

test('only a regular file under the working directory names a file', (t) => {
  const { root } = fixture(t);
  file(join(root, 'real.test.js'));
  mkdirSync(join(root, 'folder.test.js'));
  const namesFile = workspaceFiles({ cwd: root, root });
  assert.equal(namesFile('real.test.js'), true);
  assert.equal(namesFile('absent.test.js'), false);
  assert.equal(namesFile('real.test.js/child'), false);
  assert.equal(namesFile('folder.test.js'), false);
  assert.equal(namesFile(''), false);
});

test('nothing names a file without a workspace', () => {
  const namesFile = workspaceFiles(undefined);
  assert.equal(namesFile(import.meta.filename), false);
  assert.equal(namesReportedFile(namesFile, import.meta.filename), false);
});

test('a path outside the root does not name a file', (t) => {
  const { root, outside } = fixture(t);
  const external = file(join(outside, 'external.test.js'));
  const namesFile = workspaceFiles({ cwd: root, root });
  assert.equal(namesFile(external), false);
  assert.equal(namesFile('../outside/external.test.js'), false);
});

test('the root matches both its given and its real spelling', { skip: process.platform === 'win32' }, (t) => {
  const { root, outside } = fixture(t);
  const real = file(join(root, 'real.test.js'));
  const alias = join(outside, 'alias');
  symlinkSync(root, alias);
  const namesFile = workspaceFiles({ cwd: alias, root: alias });
  assert.equal(namesFile('real.test.js'), true);
  assert.equal(namesFile(realpathSync(real)), true);
});

test('an internal symlink is followed to what it points at', (t) => {
  const { root } = fixture(t);
  file(join(root, 'lib', 'target.test.js'));
  symlinkSync(join('lib', 'target.test.js'), join(root, 'file-link'));
  symlinkSync('lib', join(root, 'folder-link'));
  symlinkSync('absent', join(root, 'dangling-link'));
  const namesFile = workspaceFiles({ cwd: root, root });
  assert.equal(namesFile('file-link'), true);
  assert.equal(namesFile('folder-link'), false);
  assert.equal(namesFile('folder-link/target.test.js'), true);
  assert.equal(namesFile('dangling-link'), false);
});

test('a symlink that leaves the root is conservatively treated as a file', (t) => {
  const { root, outside } = fixture(t);
  symlinkSync(outside, join(root, 'outside-link'));
  symlinkSync(join(outside, 'absent'), join(root, 'dangling-outside-link'));
  const namesFile = workspaceFiles({ cwd: root, root });
  assert.equal(namesFile('outside-link'), true);
  assert.equal(namesFile('outside-link/absent'), true);
  assert.equal(namesFile('dangling-outside-link'), true);
});
