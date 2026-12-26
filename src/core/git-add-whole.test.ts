import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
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

function stored(repo: string) {
  return {
    index: readFileSync(join(repo, '.git', 'index')),
    objects: readdirSync(join(repo, '.git', 'objects'), { recursive: true }).map(String).sort(),
  };
}

test('a standalone dot beside another path declines the whole add before writing the index or objects', (t) => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'svega-add-whole-')));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  assert.notEqual(tryExecGitSyncInProcess(repo, ['init', '-q', '-b', 'main'], env), undefined);
  mkdirSync(join(repo, 'tracked'));
  for (const path of ['valid.txt', 'tracked/one.txt', 'tracked/two.txt']) writeFileSync(join(repo, path), `${path}\n`);
  assert.equal(add(repo, '--', 'valid.txt', 'tracked/one.txt', 'tracked/two.txt'), '');

  writeFileSync(join(repo, '.gitignore'), 'ignored.txt\n');
  writeFileSync(join(repo, 'valid.txt'), 'changed after staging\n');
  for (const path of ['new.txt', 'ignored.txt', '--literal']) writeFileSync(join(repo, path), `${path}\n`);
  rmSync(join(repo, 'tracked', 'one.txt'));

  const before = stored(repo);
  for (const args of [
    ['.', 'valid.txt'],
    ['valid.txt', '.'],
    ['.', '--', 'valid.txt'],
    ['--', '.', 'valid.txt'],
    ['valid.txt', '--', '.'],
    ['.', '--', '--literal'],
    ['.', '.', 'valid.txt'],
    ['-f', '.', 'valid.txt'],
    ['-A', '.', 'valid.txt'],
    ['--all', 'valid.txt', '.'],
    ['.', 'tracked'],
    ['.', 'tracked/one.txt'],
    ['.', 'missing.txt'],
    ['ignored.txt', '.'],
  ]) {
    assert.equal(add(repo, ...args), undefined, args.join(' '));
    assert.deepEqual(stored(repo), before, args.join(' '));
  }

  assert.equal(add(repo, '-A', 'valid.txt'), '');
  const named = stored(repo);
  assert.notDeepEqual(named.index, before.index);
  assert.ok(!named.index.includes('new.txt'));
  assert.ok(named.index.includes('tracked/one.txt'));

  assert.equal(add(repo, '--', '.'), '');
  const whole = stored(repo).index;
  for (const path of ['new.txt', '--literal', 'valid.txt', 'tracked/two.txt']) assert.ok(whole.includes(path), path);
  for (const path of ['ignored.txt', 'tracked/one.txt']) assert.ok(!whole.includes(path), path);
});
