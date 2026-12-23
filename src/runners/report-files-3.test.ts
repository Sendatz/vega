import assert from 'node:assert/strict';

import { mkdirSync, realpathSync, symlinkSync } from 'node:fs';

import { dirname, join } from 'node:path';

import test from 'node:test';

import { namesReportedFile, workspaceFiles } from './report-files.js';

import { cacheFixture, file, fixture } from './report-files.test.fixture.js';

test('an exhausted probe budget answers unknown names with the fallback and keeps cached answers', (t) => {
  const { root } = fixture(t);
  file(join(root, 'late.test.js'));
  const namesFile = workspaceFiles({ cwd: root, root });
  for (let index = 0; index < 256; index += 1) assert.equal(namesFile(`absent-${index}`), false);
  assert.equal(namesFile('late.test.js'), true);
  assert.equal(namesFile('unknown'), true);
  assert.equal(namesFile('unknown', false), false);
  assert.equal(namesReportedFile(namesFile, 'unknown'), true);
  assert.equal(namesReportedFile(namesFile, 'unknown', false), false);
  assert.equal(namesFile('absent-0'), false);

  const fresh = workspaceFiles({ cwd: root, root });
  assert.equal(fresh('unknown'), false);
  assert.equal(fresh('late.test.js'), true);
});

test('repeated cached names do not spend the probe budget', (t) => {
  const { root } = fixture(t);
  const namesFile = workspaceFiles({ cwd: root, root });
  for (let index = 0; index < 255; index += 1) namesFile(`absent-${index}`);
  for (let index = 0; index < 255; index += 1) namesFile(`absent-${index}`);
  assert.equal(namesFile('last-probe'), false);
  assert.equal(namesFile('over-budget'), true);
});

test('an internal absolute symlink under an aliased root agrees with its real spelling', async (t) => {
  const { root, outside } = await cacheFixture(t);
  const realRoot = realpathSync(root);
  const alias = join(outside, 'alias');
  symlinkSync(realRoot, alias);
  file(join(root, 'lib', 'target.test.js'));
  mkdirSync(join(root, 'packages', 'app'), { recursive: true });
  symlinkSync(join(realRoot, 'lib'), join(root, 'real-link'));
  symlinkSync(join(alias, 'lib'), join(root, 'alias-link'));
  symlinkSync(realRoot, join(root, 'real-root-link'));
  symlinkSync(alias, join(root, 'alias-root-link'));
  const links = ['real-link', 'alias-link', 'real-root-link/lib', 'alias-root-link/lib'];
  for (const [cwd, prefix] of [[alias, ''], [join(alias, 'packages', 'app'), '../../']] as const) {
    const namesFile = workspaceFiles({ cwd, root: alias });
    for (const link of links) {
      for (const name of [`${prefix}${link}`, join(realRoot, link)]) {
        assert.equal(namesFile(name), false, name);
        assert.equal(namesFile(`${name}/absent`), false, name);
        assert.equal(namesFile(`${name}/target.test.js`), true, name);
      }
    }
  }

  const canonical = workspaceFiles({ cwd: realRoot, root: realRoot });
  for (const link of ['real-link', 'real-root-link/lib']) {
    assert.equal(canonical(link), false, link);
    assert.equal(canonical(`${link}/absent`), false, link);
    assert.equal(canonical(`${link}/target.test.js`), true, link);
  }
  assert.equal(canonical('alias-link'), true, 'a spelling the workspace was not given is external');
});

test('an aliased root keeps external, cyclic and outside paths as before', async (t) => {
  const { root, outside } = await cacheFixture(t);
  const alias = join(outside, 'alias');
  symlinkSync(root, alias);
  const external = file(join(outside, 'external', 'external.test.js'));
  symlinkSync(dirname(external), join(root, 'outside-link'));
  symlinkSync(join(alias, 'second'), join(root, 'first'));
  symlinkSync(join(realpathSync(root), 'first'), join(root, 'second'));
  const namesFile = workspaceFiles({ cwd: alias, root: alias });
  assert.equal(namesFile('outside-link'), true);
  assert.equal(namesFile('outside-link/absent'), true);
  assert.equal(namesFile('first'), true);
  assert.equal(namesFile(external), false);
  assert.equal(namesFile('../external/external.test.js'), false);
});

test('absolute links through either root spelling share one hop budget', async (t) => {
  const { root, outside } = await cacheFixture(t);
  const alias = join(outside, 'alias');
  symlinkSync(root, alias);
  const spellings = [realpathSync(root), alias];
  mkdirSync(join(root, 'folder'));
  let previous = 'folder';
  for (let hop = 1; hop <= 9; hop += 1) {
    symlinkSync(join(spellings[hop % 2] ?? alias, previous), join(root, `hop-${hop}`));
    previous = `hop-${hop}`;
  }
  const namesFile = workspaceFiles({ cwd: alias, root: alias });
  assert.equal(namesFile('hop-8'), false);
  assert.equal(namesFile('hop-9'), true);
});

test('a symlink target is walked component by component under either root spelling', { skip: process.platform === 'win32' }, async (t) => {
  const { root, outside } = await cacheFixture(t);
  const alias = join(outside, 'alias');
  symlinkSync(root, alias);
  mkdirSync(join(root, 'lib', 'nested'), { recursive: true });
  file(join(root, 'lib', 'real.js'));
  const external = file(join(outside, 'sibling', 'external.js'));
  mkdirSync(join(outside, 'sibling', 'folder'));
  symlinkSync(join(outside, 'sibling', 'folder'), join(root, 'redirect'));
  for (const [spelling, prefix] of [['real', realpathSync(root)], ['alias', alias], ['relative', '.']] as const) {
    const link = (name: string, target: string): void => symlinkSync(`${prefix}/${target}`, join(root, `${spelling}-${name}`));
    symlinkSync(`${prefix}/lib/nested`, join(root, `${spelling}-shortcut`));
    link('internal', `${spelling}-shortcut/../real.js`);
    link('external', 'redirect/../external.js');
    link('loop', `${spelling}-loop/../never.js`);
    link('ordinary', 'lib/nested/../real.js');
    link('directory', `${spelling}-shortcut/..`);
    link('missing', `${spelling}-shortcut/../absent.js`);
    link('through-file', 'lib/real.js/../real.js');
    link('trailing', 'lib/real.js/');
    link('dot', 'lib/./real.js');
  }
  for (const dir of [alias, realpathSync(root)]) {
    const namesFile = workspaceFiles({ cwd: dir, root: dir });
    for (const spelling of ['real', 'alias', 'relative']) {
      if (spelling === 'alias' && dir !== alias) continue;
      const observed = ['internal', 'external', 'loop', 'ordinary'].map((name) => namesFile(`${spelling}-${name}`));
      assert.deepEqual(observed, [true, true, true, true], spelling);
      assert.equal(namesFile(`${spelling}-directory`), false, spelling);
      assert.equal(namesFile(`${spelling}-directory/real.js`), true, spelling);
      assert.equal(namesFile(`${spelling}-missing`), false, spelling);
      assert.equal(namesFile(`${spelling}-through-file`), false, spelling);
      assert.equal(namesFile(`${spelling}-trailing`), false, spelling);
      assert.equal(namesFile(`${spelling}-dot`), true, spelling);
    }
    assert.equal(namesFile('redirect'), true);
    assert.equal(namesFile(external), false);
  }
});
