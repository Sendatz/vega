import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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

function add(repo: string, ...paths: string[]): string | undefined {
  return tryExecGitSyncInProcess(repo, ['add', '--', ...paths], env);
}

function makeRepo(t: TestContext): { readonly repo: string; readonly index: string } {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'svega-add-unmatched-')));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  assert.notEqual(tryExecGitSyncInProcess(repo, ['init', '-q', '-b', 'main'], env), undefined);
  for (const path of ['valid.txt', 'tree-sibling.txt']) writeFileSync(join(repo, path), `${path}\n`);
  return { repo, index: join(repo, '.git', 'index') };
}

function stored(repo: string, index: string) {
  return {
    index: existsSync(index) ? readFileSync(index) : undefined,
    objects: readdirSync(join(repo, '.git', 'objects'), { recursive: true }).map(String).sort(),
  };
}

function refuse(repo: string, index: string, ...paths: string[]): void {
  const before = stored(repo, index);
  assert.equal(add(repo, ...paths), undefined, paths.join(' '));
  assert.deepEqual(stored(repo, index), before, paths.join(' '));
}

test('an unmatched explicit path declines the whole add before writing the index or objects', (t) => {
  const { repo, index } = makeRepo(t);
  refuse(repo, index, 'absent.txt');
  refuse(repo, index, 'valid.txt', 'absent.txt');
  refuse(repo, index, 'absent.txt', 'valid.txt');

  assert.equal(add(repo, 'valid.txt', 'tree-sibling.txt'), '');
  writeFileSync(join(repo, 'valid.txt'), 'changed after staging\n');
  refuse(repo, index, 'tree');
  refuse(repo, index, 'valid.txt', 'absent.txt');
  rmSync(join(repo, 'tree-sibling.txt'));
  refuse(repo, index, 'tree-sibling.txt', 'absent.txt');
});

test('staged deletion of a tracked file and a vanished tracked directory stays in process', (t) => {
  const { repo, index } = makeRepo(t);
  mkdirSync(join(repo, 'tree', 'sub'), { recursive: true });
  for (const path of ['gone.txt', 'tree/a.txt', 'tree/sub/b.txt']) writeFileSync(join(repo, path), `${path}\n`);
  assert.equal(add(repo, 'gone.txt', 'tree', 'tree-sibling.txt'), '');
  assert.ok(readFileSync(index).includes('tree/sub/b.txt'));

  rmSync(join(repo, 'gone.txt'));
  rmSync(join(repo, 'tree'), { recursive: true });
  assert.equal(add(repo, 'gone.txt', 'tree', 'valid.txt'), '');
  const staged = readFileSync(index);
  for (const path of ['gone.txt', 'tree/a.txt', 'tree/sub/b.txt']) assert.ok(!staged.includes(path), path);
  for (const path of ['valid.txt', 'tree-sibling.txt']) assert.ok(staged.includes(path), path);
});
