import assert from 'node:assert/strict';

import { mkdirSync, rmSync, symlinkSync } from 'node:fs';

import { join } from 'node:path';

import test from 'node:test';

import { workspaceFiles } from './report-files.js';

import { cacheFixture, directoryProof, file } from './report-files.test.fixture.js';

const posixOnly = { skip: process.platform === 'win32' };

test('a root alias whose stored target has a parent component maps to the physical root', posixOnly, async (t) => {
  const { root: base } = await cacheFixture(t);
  const root = join(base, 'nested', 'repo');
  mkdirSync(join(base, 'nested', 'dir'), { recursive: true });
  mkdirSync(join(root, 'lib'), { recursive: true });
  file(join(root, 'file'));
  file(join(root, 'lib', 'hit'));
  file(join(base, 'repo', 'decoy'));
  symlinkSync(join(base, 'nested', 'dir'), join(base, 'step'));
  const names = ['internal', 'internal/missing', 'internal/hit', 'file', 'decoy'];
  const stored = { plain: root, absolute: `${base}/step/../repo`, relative: 'step/../repo' };
  for (const [id, target] of Object.entries(stored)) {
    const alias = join(base, `alias-${id}`);
    symlinkSync(target, alias);
    for (const spelling of [alias, `${base}/step/../repo`]) {
      rmSync(join(root, 'internal'), { force: true });
      symlinkSync(`${spelling}/lib`, join(root, 'internal'));
      const namesFile = workspaceFiles({ cwd: spelling, root: spelling });
      assert.deepEqual(names.map((name) => namesFile(name)), [false, false, true, true, false], `${id} ${spelling}`);
    }
  }
});

test('a complete source directory has no multiline child, and subdirectories are not walked', posixOnly, async (t) => {
  const { root } = await cacheFixture(t);
  const cwd = join(root, 'tools');
  file(join(cwd, 'own.test.MJS'));
  file(join(cwd, 'notes.txt'));
  file(join(cwd, 'nested', 'hidden\n.js'));
  assert.equal(directoryProof(cwd, root), true);
  assert.equal(directoryProof(`${cwd}/`, root), true);
});

test('a directory without a regular source file proves nothing', async (t) => {
  const { root } = await cacheFixture(t);
  assert.equal(directoryProof(root), false);
  file(join(root, 'notes.txt'));
  mkdirSync(join(root, 'folder.js'));
  assert.equal(directoryProof(root), false);
  file(join(root, 'source.ts'));
  assert.equal(directoryProof(root), true);
});

test('a CR or LF in any child name proves nothing', posixOnly, async (t) => {
  const { root } = await cacheFixture(t);
  for (const [index, name] of ['line\nfeed.js', 'carriage\rreturn.txt', 'folder\n'].entries()) {
    const cwd = join(root, `case-${index}`);
    file(join(cwd, 'source.js'));
    if (name.startsWith('folder')) mkdirSync(join(cwd, name));
    else file(join(cwd, name));
    assert.equal(directoryProof(cwd, root), false, JSON.stringify(name));
  }
});

test('a linked child proves nothing', async (t) => {
  const { root, outside } = await cacheFixture(t);
  file(join(outside, 'external.js'));
  file(join(root, 'target', 'inner.js'));
  const targets = ['../target/inner.js', '../target', join(outside, 'external.js'), 'absent'];
  for (const [index, target] of targets.entries()) {
    const cwd = join(root, `case-${index}`);
    file(join(cwd, 'source.js'));
    symlinkSync(target, join(cwd, 'link'));
    assert.equal(directoryProof(cwd, root), false, target);
  }
});

test('only a real directory reached without links or parent steps inside the root is read', async (t) => {
  const { root, outside } = await cacheFixture(t);
  file(join(root, 'real', 'nested', 'source.js'));
  file(join(outside, 'source.js'));
  file(join(root, 'source.js'));
  symlinkSync('real', join(root, 'via'));
  symlinkSync(join('real', 'nested'), join(root, 'leaf'));
  symlinkSync(outside, join(root, 'away'));
  const alias = join(outside, 'alias');
  symlinkSync(root, alias);
  assert.equal(directoryProof(join(root, 'real', 'nested'), root), true);
  for (const cwd of [
    join(root, 'via', 'nested'),
    join(root, 'leaf'),
    join(root, 'away'),
    outside,
    `${root}/real/..`,
    join(root, 'absent'),
    join(root, 'source.js'),
    alias,
  ]) assert.equal(directoryProof(cwd, root), false, cwd);
  assert.equal(directoryProof(alias, alias), false);
  assert.equal(directoryProof(join(alias, 'real', 'nested'), alias), false);
  assert.equal(directoryProof(root, `${root}/real/..`), false);
  assert.equal(workspaceFiles(undefined).noMultilineChildren(), false);
});
