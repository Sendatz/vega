import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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

function init(dir: string): void {
  assert.notEqual(tryExecGitSyncInProcess(dir, ['init', '-q', '-b', 'main'], env), undefined);
}

function makeRepo(t: TestContext): { readonly repo: string; readonly index: string } {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'svega-add-interior-')));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  init(repo);
  mkdirSync(join(repo, 'deps', 'lib', 'deep'), { recursive: true });
  for (const path of ['valid.txt', 'deps/plain.txt', 'deps/lib/a.txt', 'deps/lib/deep/leaf.txt']) {
    writeFileSync(join(repo, path), `${path}\n`);
  }
  return { repo, index: join(repo, '.git', 'index') };
}

function stored(repo: string, index: string) {
  return {
    index: existsSync(index) ? readFileSync(index) : undefined,
    objects: readdirSync(join(repo, '.git', 'objects'), { recursive: true }).map(String).sort(),
  };
}

function refuseAll(repo: string, index: string, requests: readonly (readonly string[])[]): void {
  const before = stored(repo, index);
  for (const args of requests) {
    assert.equal(add(repo, ...args), undefined, args.join(' '));
    assert.deepEqual(stored(repo, index), before, args.join(' '));
  }
}

test('explicit add inside a nested repository declines before writing the index or objects', (t) => {
  const { repo, index } = makeRepo(t);
  init(join(repo, 'deps', 'lib'));
  const requests = [
    ['deps/lib/a.txt'],
    ['--', 'deps/lib/a.txt'],
    ['-f', 'deps/lib/a.txt'],
    ['valid.txt', 'deps/lib/a.txt'],
    ['--', 'deps/lib/a.txt', 'valid.txt'],
    ['deps/lib/deep/leaf.txt'],
    ['--', 'valid.txt', 'deps/lib/deep/'],
  ];
  refuseAll(repo, index, requests);

  assert.equal(add(repo, '--', 'valid.txt', 'deps/plain.txt'), '');
  const staged = readFileSync(index);
  for (const path of ['valid.txt', 'deps/plain.txt']) assert.ok(staged.includes(path), path);
  assert.ok(!staged.includes('deps/lib'));

  writeFileSync(join(repo, 'valid.txt'), 'changed after staging\n');
  refuseAll(repo, index, requests);
});

test('explicit add below a directory symlink declines while the link itself can be staged', (t) => {
  const { repo, index } = makeRepo(t);
  writeFileSync(join(repo, 'deps', 'lib', 'が.txt'.normalize('NFC')), 'composed\n');
  symlinkSync(join(repo, 'deps', 'lib'), join(repo, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(readFileSync(join(repo, 'link', 'a.txt'), 'utf8'), 'deps/lib/a.txt\n');
  refuseAll(repo, index, [
    ['link/a.txt'],
    ['-f', '--', 'valid.txt', 'link/a.txt'],
    ['valid.txt', 'link/deep/leaf.txt'],
    ['--', 'valid.txt', 'link/deep/'],
    ['--', 'valid.txt', `link/${'が.txt'.normalize('NFC')}`],
  ]);

  assert.equal(add(repo, '--', 'link', 'deps/lib/a.txt'), '');
  const staged = readFileSync(index);
  for (const path of ['link', 'deps/lib/a.txt']) assert.ok(staged.includes(path), path);
  assert.ok(!staged.includes('link/'));
});

test('ordinary parents keep forced ignored files and vanished tracked paths in process', (t) => {
  const { repo, index } = makeRepo(t);
  writeFileSync(join(repo, '.gitignore'), 'plain.txt\n');
  assert.equal(add(repo, '-f', 'deps/plain.txt', 'deps/lib/deep/leaf.txt'), '');
  assert.ok(readFileSync(index).includes('deps/plain.txt'));

  rmSync(join(repo, 'deps', 'lib'), { recursive: true });
  assert.equal(add(repo, '--', 'deps/lib/deep/leaf.txt', 'valid.txt'), '');
  const staged = readFileSync(index);
  assert.ok(!staged.includes('deps/lib/deep/leaf.txt'));
  for (const path of ['deps/plain.txt', 'valid.txt']) assert.ok(staged.includes(path), path);
});
