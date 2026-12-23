import assert from 'node:assert/strict';

import { mkdirSync, realpathSync, symlinkSync } from 'node:fs';

import { basename, dirname, isAbsolute, join } from 'node:path';

import test from 'node:test';

import { workspaceFiles } from './report-files.js';

import { cacheFixture, file, osSeesFile } from './report-files.test.fixture.js';

const posixOnly = { skip: process.platform === 'win32' };

test('a symlink target that climbs above the root is conservatively treated as a file', posixOnly, async (t) => {
  const { root } = await cacheFixture(t);
  mkdirSync(join(root, 'folder'));
  symlinkSync('../root/folder', join(root, 'relative-climb'));
  symlinkSync(`${realpathSync(root)}/../root/folder`, join(root, 'absolute-climb'));
  const namesFile = workspaceFiles({ cwd: root, root });
  assert.equal(namesFile('relative-climb'), true);
  assert.equal(namesFile('absolute-climb'), true);
});

test('redundant delimiters and dot components in a symlink target root prefix stay internal', posixOnly, async (t) => {
  const { root, outside } = await cacheFixture(t);
  const realRoot = realpathSync(root);
  const alias = join(outside, 'alias');
  symlinkSync(realRoot, alias);
  file(join(root, 'lib', 'file'));
  const spellings: string[] = [];
  for (const spelling of [realRoot, alias]) {
    const parent = dirname(spelling);
    const name = basename(spelling);
    spellings.push(
      `${parent}//${name}`,
      `${parent}/./${name}`,
      `/${spelling}`,
      `/.${spelling}`,
      `/.//./${parent.slice(1)}/.//${name}`,
    );
  }
  const namesFile = workspaceFiles({ cwd: alias, root: alias });
  for (const [index, spelling] of spellings.entries()) {
    const link = (suffix: string, rest: string): string => {
      symlinkSync(`${spelling}${rest}`, join(root, `${suffix}-${index}`));
      return `${suffix}-${index}`;
    };
    const folder = link('folder', '/lib');
    assert.equal(namesFile(folder), false, spelling);
    assert.equal(namesFile(`${folder}/absent`), false, spelling);
    assert.equal(namesFile(`${folder}/file`), true, spelling);
    assert.equal(namesFile(link('root', '')), false, spelling);
    assert.equal(namesFile(link('plain', '/lib/file')), true, spelling);
    assert.equal(namesFile(link('trailing', '/lib/file/')), false, spelling);
    assert.equal(namesFile(link('dot', '/lib/file/.')), false, spelling);
  }
});

test('a symlink target whose prefix only resembles a root is conservatively treated as a file', posixOnly, async (t) => {
  const { root, outside } = await cacheFixture(t);
  const realRoot = realpathSync(root);
  const alias = join(outside, 'alias');
  symlinkSync(realRoot, alias);
  mkdirSync(join(root, 'lib'));
  const targets = [
    `${realRoot}-neighbor/lib`,
    `${alias}-neighbor/lib`,
    `${dirname(realRoot)}//./${basename(realRoot)}.neighbor/lib`,
    `${dirname(realRoot)}/../${basename(dirname(realRoot))}/${basename(realRoot)}/lib`,
    dirname(realRoot),
  ];
  const namesFile = workspaceFiles({ cwd: alias, root: alias });
  for (const [index, target] of targets.entries()) {
    symlinkSync(target, join(root, `neighbor-${index}`));
    assert.equal(namesFile(`neighbor-${index}`), true, target);
  }
});

test('a linked working directory applies parent components in operating system order', posixOnly, async (t) => {
  const { root } = await cacheFixture(t);
  mkdirSync(join(root, 'nested', 'child'), { recursive: true });
  symlinkSync('nested/child', join(root, 'via'));
  symlinkSync('../only-real.js', join(root, 'nested', 'child', 'file-link'));
  symlinkSync('absent', join(root, 'nested', 'dangling'));
  file(join(root, 'nested', 'only-real.js'));
  file(join(root, 'only-lexical.js'));
  const cwd = `${root}/via`;
  const namesFile = workspaceFiles({ cwd, root });
  const names = [
    '../only-real.js',
    '../only-lexical.js',
    '../../only-lexical.js',
    '../../via/../only-real.js',
    '../child/../only-real.js',
    './/..//./only-real.js',
    'file-link',
    'file-link/',
    'file-link/.',
    'file-link/../only-real.js',
    '../only-real.js/',
    '../only-real.js/.',
    '../only-real.js/..',
    '../only-real.js/../only-real.js',
    'absent/../../only-real.js',
    '../dangling',
    '../dangling/../only-real.js',
    '..',
    '../',
    '.',
    `../../../${basename(root)}/only-lexical.js`,
    `../../../../${basename(dirname(root))}/../${basename(dirname(root))}/${basename(root)}/only-lexical.js`,
    `${root}/via/../only-real.js`,
    `${root}/via/../only-lexical.js`,
  ];
  for (const name of names) {
    assert.equal(namesFile(name), osSeesFile(isAbsolute(name) ? name : `${cwd}/${name}`), name);
  }
});

test('a linked directory inside a reported name keeps its physical parent', async (t) => {
  const { root } = await cacheFixture(t);
  mkdirSync(join(root, 'nested', 'child'), { recursive: true });
  symlinkSync('nested/child', join(root, 'via'));
  file(join(root, 'nested', 'only-real.js'));
  file(join(root, 'only-lexical.js'));
  const namesFile = workspaceFiles({ cwd: root, root });
  assert.equal(namesFile('via/../only-real.js'), true);
  assert.equal(namesFile('via/../only-lexical.js'), false);
});

test('escaping by name components is outside while escaping by a link is indeterminate', async (t) => {
  const { root, outside } = await cacheFixture(t);
  file(join(outside, 'external.js'));
  mkdirSync(join(root, 'nested', 'child'), { recursive: true });
  symlinkSync('nested/child', join(root, 'via'));
  symlinkSync(outside, join(root, 'away'));
  symlinkSync('../..', join(root, 'nested', 'climb'));
  const linked = workspaceFiles({ cwd: `${root}/via`, root });
  assert.equal(linked('../../../outside/external.js'), false);
  assert.equal(linked('../../../outside/absent.js'), false);
  assert.equal(linked('../../away/../outside/external.js'), true);
  assert.equal(linked('../climb/absent.js'), true);
  assert.equal(workspaceFiles({ cwd: `${root}/away`, root })('absent.js'), true);
});
