import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { tryExecGitSyncInProcess } from './git.js';

const env: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};

function add(repo: string, ...args: string[]): string | undefined {
  return tryExecGitSyncInProcess(repo, ['add', ...args], env);
}

function makeRepo(t: TestContext): { readonly repo: string; readonly index: string } {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'svega-add-slash-')));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  assert.notEqual(tryExecGitSyncInProcess(repo, ['init', '-q', '-b', 'main'], env), undefined);
  mkdirSync(join(repo, 'tracked'));
  for (const path of ['valid.txt', 'tracked/one.txt', 'tracked/two.txt']) writeFileSync(join(repo, path), `${path}\n`);
  assert.equal(add(repo, '--', 'valid.txt', 'tracked/one.txt', 'tracked/two.txt'), '');
  return { repo, index: join(repo, '.git', 'index') };
}

function stored(repo: string, index: string) {
  return {
    index: existsSync(index) ? readFileSync(index) : undefined,
    objects: readdirSync(join(repo, '.git', 'objects'), { recursive: true }).map(String).sort(),
  };
}

function refuse(repo: string, index: string, ...args: string[]): void {
  const before = stored(repo, index);
  assert.equal(add(repo, ...args), undefined, args.join(' '));
  assert.deepEqual(stored(repo, index), before, args.join(' '));
}

test('a trailing slash on anything but a directory declines the whole add before writing the index or objects', (t) => {
  const { repo, index } = makeRepo(t);
  writeFileSync(join(repo, 'valid.txt'), 'changed after staging\n');
  writeFileSync(join(repo, 'new.txt'), 'new\n');
  symlinkSync(join(repo, 'tracked'), join(repo, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  if (process.platform === 'win32') linkSync(join(repo, 'valid.txt'), join(repo, 'file-link'));
  else symlinkSync(join(repo, 'valid.txt'), join(repo, 'file-link'), 'file');
  assert.equal(readFileSync(join(repo, 'link', 'one.txt'), 'utf8'), 'tracked/one.txt\n');
  assert.equal(readFileSync(join(repo, 'file-link'), 'utf8'), 'changed after staging\n');

  refuse(repo, index, '--', 'valid.txt/');
  refuse(repo, index, '-f', '--', 'valid.txt//');
  refuse(repo, index, '--', 'new.txt', 'tracked/one.txt/');
  refuse(repo, index, '--', 'link/');
  refuse(repo, index, '--', 'link//', 'new.txt');
  refuse(repo, index, '-f', '--', 'new.txt', 'link/');
  refuse(repo, index, '--', 'file-link/');

  rmSync(join(repo, 'tracked', 'one.txt'));
  refuse(repo, index, '--', 'tracked/one.txt/');
  refuse(repo, index, '--', 'new.txt', 'tracked/one.txt/');
  refuse(repo, index, '--', 'tracked/one.txt//', 'new.txt');
});

test('a trailing slash on a tracked file replaced by a directory declines the whole add', (t) => {
  const { repo, index } = makeRepo(t);
  writeFileSync(join(repo, 'new.txt'), 'new\n');
  rmSync(join(repo, 'valid.txt'));
  mkdirSync(join(repo, 'valid.txt'));

  refuse(repo, index, '--', 'valid.txt/');
  refuse(repo, index, '-f', '--', 'valid.txt//');
  refuse(repo, index, '--', 'new.txt', 'valid.txt/');
  refuse(repo, index, '-f', '--', 'new.txt', 'valid.txt/');
  refuse(repo, index, '--', 'valid.txt/', 'new.txt');
  refuse(repo, index, '--', 'valid.txt', 'valid.txt/');

  writeFileSync(join(repo, 'valid.txt', 'inner.txt'), 'inner\n');
  refuse(repo, index, '--', 'valid.txt/');
  refuse(repo, index, '-f', '--', 'new.txt', 'valid.txt//');
});

test('a trailing slash on an existing or removed tracked directory stays in process', (t) => {
  const { repo, index } = makeRepo(t);
  writeFileSync(join(repo, 'tracked', 'three.txt'), 'three\n');
  assert.equal(add(repo, '--', 'tracked/'), '');
  assert.ok(readFileSync(index).includes('tracked/three.txt'));

  rmSync(join(repo, 'tracked'), { recursive: true });
  assert.equal(add(repo, '--', 'tracked//'), '');
  const staged = readFileSync(index);
  assert.ok(!staged.includes('tracked/'));
  assert.ok(staged.includes('valid.txt'));
});
