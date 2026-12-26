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
const nestedIgnored = 'dir/sub/ignored.txt';

function add(repo: string, ...args: string[]): string | undefined {
  return tryExecGitSyncInProcess(repo, ['add', ...args], env);
}

function makeRepo(t: TestContext): { readonly repo: string; readonly index: string } {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'svega-add-ignore-')));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  assert.notEqual(tryExecGitSyncInProcess(repo, ['init', '-q', '-b', 'main'], env), undefined);
  mkdirSync(join(repo, 'dir', 'sub'), { recursive: true });
  writeFileSync(join(repo, 'dir', '.gitignore'), 'ignored.txt\n');
  for (const path of ['valid.txt', 'dir/ignored.txt', nestedIgnored]) writeFileSync(join(repo, path), `${path}\n`);
  return { repo, index: join(repo, '.git', 'index') };
}

function stored(repo: string, index: string) {
  return {
    index: existsSync(index) ? readFileSync(index) : undefined,
    objects: readdirSync(join(repo, '.git', 'objects'), { recursive: true }).map(String).sort(),
  };
}

test('explicit add below a nested .gitignore declines before writing the index or objects', (t) => {
  const { repo, index } = makeRepo(t);
  const refuseAll = (): void => {
    const before = stored(repo, index);
    for (const paths of [
      ['dir/ignored.txt'],
      [nestedIgnored],
      ['valid.txt', nestedIgnored],
      ['dir/ignored.txt', 'valid.txt'],
      ['dir/sub'],
    ]) {
      assert.equal(add(repo, '--', ...paths), undefined, paths.join(' '));
      assert.deepEqual(stored(repo, index), before, paths.join(' '));
    }
  };

  refuseAll();
  assert.equal(add(repo, '--', 'valid.txt'), '');
  assert.ok(readFileSync(index).includes('valid.txt'));
  writeFileSync(join(repo, 'valid.txt'), 'changed after staging\n');
  refuseAll();
});

test('a nested .gitignore keeps forced adds, tracked updates and tracked deletions in process', (t) => {
  const { repo, index } = makeRepo(t);
  assert.equal(add(repo, '-f', '--', nestedIgnored), '');
  const forced = readFileSync(index);
  assert.ok(forced.includes(nestedIgnored));

  writeFileSync(join(repo, nestedIgnored), 'tracked update\n');
  assert.equal(add(repo, '--', nestedIgnored), '');
  const updated = readFileSync(index);
  assert.ok(updated.includes(nestedIgnored));
  assert.notDeepEqual(updated, forced);

  rmSync(join(repo, nestedIgnored));
  assert.equal(add(repo, '--', 'valid.txt', nestedIgnored), '');
  const deleted = readFileSync(index);
  assert.ok(deleted.includes('valid.txt'));
  assert.ok(!deleted.includes(nestedIgnored));
});
