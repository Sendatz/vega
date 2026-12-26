import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { tryExecGitSyncInProcess } from './git.js';

type ObjectFormat = 'sha1' | 'sha256';

const env: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};

const layouts: readonly (readonly [ObjectFormat, string])[] = [
  ['sha1', 'entry'],
  ['sha256', 'apps/site/bundle'],
];

function add(repo: string, ...args: string[]): string | undefined {
  return tryExecGitSyncInProcess(repo, ['add', ...args], env);
}

function write(repo: string, path: string, content = `${path}\n`): void {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), content);
}

function makeRepo(t: TestContext, format: ObjectFormat, paths: readonly string[]): string {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'svega-add-ancestor-')));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  assert.notEqual(tryExecGitSyncInProcess(repo, ['init', '-q', '-b', 'main', `--object-format=${format}`], env), undefined);
  for (const path of paths) write(repo, path);
  assert.equal(add(repo, '--', ...paths), '');
  assert.deepEqual(stagedPaths(repo, format), [...paths].sort());
  return repo;
}

function stagedPaths(repo: string, format: ObjectFormat): string[] {
  const raw = readFileSync(join(repo, '.git', 'index'));
  const nameOffset = format === 'sha256' ? 74 : 62;
  const paths: string[] = [];
  let offset = 12;
  for (let left = raw.readUInt32BE(8); left > 0; left--) {
    const end = raw.indexOf(0, offset + nameOffset);
    paths.push(raw.toString('utf8', offset + nameOffset, end));
    offset += (end - offset + 8) & ~7;
  }
  return paths;
}

function stored(repo: string) {
  return {
    index: readFileSync(join(repo, '.git', 'index')),
    objects: readdirSync(join(repo, '.git', 'objects'), { recursive: true }).map(String).sort(),
  };
}

test('adding below a tracked file that became a directory declines before writing the index or objects', (t) => {
  for (const [format, name] of layouts) {
    const siblings = ['valid.txt', `${name}-0.txt`, `${name}.txt`];
    const child = `${name}/sub/a.txt`;
    const repo = makeRepo(t, format, [name, ...siblings]);
    rmSync(join(repo, name));
    write(repo, child);
    write(repo, 'valid.txt', 'changed after staging\n');

    const before = stored(repo);
    for (const args of [
      ['--', child],
      ['-f', child],
      [`${name}/sub`],
      ['--', `${name}/sub/`],
      ['--', 'valid.txt', child],
      ['-f', '--', child, 'valid.txt'],
    ]) {
      assert.equal(add(repo, ...args), undefined, args.join(' '));
      assert.deepEqual(stored(repo), before, args.join(' '));
    }

    assert.equal(add(repo, '--', 'valid.txt', `${name}.txt`), '');
    assert.deepEqual(stagedPaths(repo, format), [name, ...siblings].sort());

    assert.equal(add(repo, '--', name, child), '');
    assert.deepEqual(stagedPaths(repo, format), [child, ...siblings].sort());
    assert.equal(add(repo, '--', `${name}/sub/`), '');
    assert.deepEqual(stagedPaths(repo, format), [child, ...siblings].sort());
  }
});

test('adding a file that replaced a tracked directory drops every entry below it', (t) => {
  for (const [format, name] of layouts) {
    const siblings = ['valid.txt', `${name}-0.txt`, `${name}.txt`];
    const repo = makeRepo(t, format, [...siblings, `${name}/b.txt`, `${name}/sub/a.txt`]);
    rmSync(join(repo, name), { recursive: true });
    write(repo, name);
    write(repo, 'valid.txt', 'changed after staging\n');

    assert.equal(add(repo, '--', 'valid.txt', name), '');
    assert.deepEqual(stagedPaths(repo, format), [name, ...siblings].sort());
    assert.equal(add(repo, '--', name, 'valid.txt'), '');
    assert.deepEqual(stagedPaths(repo, format), [name, ...siblings].sort());
  }
});

test('directories whose names only begin like a tracked file stay in process', (t) => {
  const repo = makeRepo(t, 'sha1', ['entry', 'entry.txt']);
  write(repo, 'entry-dir/entry');
  write(repo, 'entry.d/sub/a.txt');
  assert.equal(add(repo, '--', 'entry-dir/entry'), '');
  assert.equal(add(repo, '-f', '--', 'entry.d/sub/'), '');
  assert.deepEqual(stagedPaths(repo, 'sha1'), ['entry', 'entry-dir/entry', 'entry.d/sub/a.txt', 'entry.txt'].sort());
});
