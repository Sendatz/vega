import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { tryCheckGitRefFormat } from '../core/git.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from '../core/git-operations.test.fixture.js';
import { decodeCallerRecords } from './caller-records.js';

const posixOnly = { skip: process.platform === 'win32' };

async function repository(t: TestContext, format: 'sha1' | 'sha256' = 'sha1') {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const cwd = await mkdtemp(join(cacheRoot, 'caller records-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const env = {
    PATH: process.env['PATH'], HOME: cwd, XDG_CONFIG_HOME: cwd,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
  };
  const identity = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
  const inProcess = (...args: string[]) => tryExecGitSyncInProcess(cwd, [...identity, ...args], env);
  const git = (...args: string[]): string => {
    const full = [...identity, ...args];
    const fast = inProcess(...args);
    if (fast !== undefined) return fast;
    return execFileSync('git', full, { cwd, env, encoding: 'utf8', stdio: 'pipe' });
  };
  git('init', '-q', '--template=', '--object-format=' + format, '-b', 'main');
  const status = () => decodeCallerRecords(git(
    '--no-optional-locks', 'status', '--porcelain=v2', '-z', '--branch', '--no-renames', '--untracked-files=all',
  ));
  const write = (path: string, text: string) => writeFile(join(cwd, path), text);
  return { cwd, git, inProcess, status, write };
}

const unusual = '  first\tsecond\nthird\\last  ';

test('preserves initial, detached and branch identity and untracked names', posixOnly, async (t) => {
  const { git, status, write } = await repository(t);
  await write(unusual, 'new');
  assert.deepEqual(status(), {
    head: '(initial)', branch: 'main', entries: [{ path: unusual, record: '? ' + unusual }],
  });
  git('add', '-A');
  git('commit', '-qm', 'initial');
  const head = git('rev-parse', 'HEAD').trim();
  git('switch', '-qc', 'topic/test', '--track', 'main');
  assert.deepEqual(status(), { head, branch: 'topic/test', entries: [] });
  git('switch', '-q', '--detach');
  assert.deepEqual(status(), { head, branch: '(detached)', entries: [] });
});

test('keeps both the deleted source and the staged destination of a rename', posixOnly, async (t) => {
  const { git, status, write } = await repository(t, 'sha256');
  await write('source', 'contents');
  git('add', 'source');
  git('commit', '-qm', 'initial');
  const blob = git('rev-parse', 'HEAD:source').trim();
  const zero = '0'.repeat(64);
  git('mv', 'source', unusual);
  assert.deepEqual(status().entries, [
    { path: unusual, record: `1 A. N... 000000 100644 100644 ${zero} ${blob} ${unusual}` },
    { path: 'source', record: `1 D. N... 100644 000000 000000 ${blob} ${zero} source` },
  ]);
});

test('distinguishes an index-only change while worktree content and MM stay the same', async (t) => {
  const { git, status, write } = await repository(t);
  await write('file', 'committed');
  git('add', 'file');
  git('commit', '-qm', 'initial');
  const headBlob = git('rev-parse', 'HEAD:file').trim();
  await write('file', 'first');
  git('add', 'file');
  const first = git('rev-parse', ':file').trim();
  await write('file', 'second');
  git('add', 'file');
  const second = git('rev-parse', ':file').trim();
  await write('file', 'unstaged');
  const prefix = '1 MM N... 100644 100644 100644 ' + headBlob + ' ';
  assert.deepEqual(status().entries, [{ path: 'file', record: prefix + second + ' file' }]);
  git('update-index', '--cacheinfo', '100644', first, 'file');
  assert.deepEqual(status().entries, [{ path: 'file', record: prefix + first + ' file' }]);
});

function unmergedIndex(indexes: readonly Buffer[], path: string): Buffer {
  const entryLength = (62 + Buffer.byteLength(path) + 8) & ~7;
  const header = Buffer.from('DIRC\0\0\0\x02\0\0\0\0', 'latin1');
  header.writeUInt32BE(indexes.length, 8);
  const entries = indexes.map((index, position) => {
    const entry = Buffer.from(index.subarray(12, 12 + entryLength));
    entry.writeUInt16BE(entry.readUInt16BE(60) | ((position + 1) << 12), 60);
    return entry;
  });
  const body = Buffer.concat([header, ...entries]);
  return Buffer.concat([body, createHash('sha1').update(body).digest()]);
}

test('preserves all three conflict stages and the unmerged name', posixOnly, async (t) => {
  const { cwd, git, inProcess, status, write } = await repository(t);
  const gitDir = join(cwd, '.git');
  const committed = async () => ({
    blob: git('rev-parse', 'HEAD:' + unusual).trim(),
    index: await readFile(join(gitDir, 'index')),
  });
  const state = async () => ({
    names: (await readdir(gitDir)).sort(),
    contents: await Promise.all([
      join(gitDir, 'index'), join(gitDir, 'HEAD'),
      join(gitDir, 'refs/heads/main'), join(gitDir, 'refs/heads/other'), join(cwd, unusual),
    ].map((path) => readFile(path, 'base64'))),
  });
  await write(unusual, 'base\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  const base = await committed();
  git('switch', '-qc', 'other');
  await write(unusual, 'other\n');
  git('commit', '-qam', 'other');
  const other = await committed();
  git('switch', '-q', 'main');
  await write(unusual, 'main\n');
  git('commit', '-qam', 'main');
  const main = await committed();
  const blobs = [base.blob, main.blob, other.blob];
  assert.equal(new Set(blobs).size, 3);

  const before = await state();
  assert.equal(inProcess('merge', 'other'), undefined);
  assert.deepEqual(await state(), before);

  await writeFile(join(gitDir, 'index'), unmergedIndex([base.index, main.index, other.index], unusual));
  const stages = [1, 2, 3].map((stage) => git('rev-parse', ':' + stage + ':' + unusual).trim());
  assert.deepEqual(stages, blobs);
  const record = 'u UU N... 100644 100644 100644 100644 ' + stages.join(' ') + ' ' + unusual;
  assert.deepEqual(status().entries, [{ path: unusual, record }]);
});

const oid = 'a'.repeat(40);
const head = '# branch.oid ' + oid + '\0';
const branch = '# branch.head main\0';
const headers = head + branch;
const ordinary = '1 .M N... 100644 100644 100644 ' + oid + ' ' + oid + ' ';

test('refuses incomplete, duplicate or malformed branch identity and missing delimiters', () => {
  for (const raw of [
    '', head, branch, headers + head, headers + branch, headers.slice(0, -1), headers + '? path',
    '# branch.oid bad\0' + branch, head + '# branch.head \0', head + '# branch.head two words\0',
    head + '# branch.head bad\ufffdname\0',
  ]) assert.throws(() => decodeCallerRecords(raw), JSON.stringify(raw));
});

test('accepts branch names exactly as Git checks refs/heads and preserves their spelling', () => {
  for (const name of [
    'a//b', 'a/b', '/a', 'a/', '.a', 'a/.b', 'a./b', 'a/b.', 'a.lock/b', 'a/b.lock', 'a.locked/b',
    'a..b', 'a@{b', '@', 'a@b', '-a', "user's+topic", '開発/機能', 'a]b',
    'a b', 'a\x01b', 'a\tb', 'a\nb', 'a\x1fb', 'a\x7fb', 'a~b', 'a^b', 'a:b', 'a?b', 'a*b', 'a[b', 'a\\b',
  ]) {
    const valid = tryCheckGitRefFormat('refs/heads/' + name);
    const decode = () => decodeCallerRecords(head + '# branch.head ' + name + '\0');
    if (valid) {
      assert.equal(decode().branch, name);
    } else {
      assert.throws(decode, JSON.stringify(name));
    }
  }
});

test('refuses malformed fields and unsupported status records', () => {
  for (const record of [
    '', '!', '?', '# other header', '2 R. N... old\0new', '1 .M short', 'u UU short', ordinary,
    ordinary.replace('.M', 'XX') + 'file', ordinary.replace('100644', 'wrong') + 'file',
    ordinary.replace(oid, 'bad') + 'file', ordinary.replace('N...', 'oops') + 'file',
  ]) assert.throws(() => decodeCallerRecords(headers + record + '\0'), JSON.stringify(record));
});

test('refuses ambiguous or non-relative paths without normalizing Git names', () => {
  for (const path of ['', '/root', './file', '../file', 'a/./b', 'a/../b', 'a//b', 'dir/', 'bad\ufffdname']) {
    for (const prefix of ['? ', ordinary]) {
      assert.throws(() => decodeCallerRecords(headers + prefix + path + '\0'), JSON.stringify(path));
    }
  }
});
