import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { execGit, tryAddLinkedWorktreeInProcess, tryCommitAllLooseSync, tryWriteSnapshotTreeAndIndexInProcess } from './git.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from './git-operations.test.fixture.js';
import { withAmbientEnv } from './signing-env.js';

type ObjectFormat = 'sha1' | 'sha256';

const env: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};
const posix = process.platform !== 'win32';
const paths = ['a', 'bb', 'ccc', 'd.sh', 'empty', 'dir/ø', 'dir/日', 'dir/sub/日ø本'];
const smallPaths = ['a', 'd.sh', 'dir/日'];
const executable = new Set(['d.sh', 'dir/日']);

function git(cwd: string, ...args: string[]): void {
  assert.notEqual(tryExecGitSyncInProcess(cwd, args, env), undefined, `not handled in process: git ${args.join(' ')}`);
}

function makeRepo(t: TestContext, format: ObjectFormat = 'sha1'): { readonly repo: string; readonly index: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-index-entry-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main', `--object-format=${format}`);
  return { repo, index: join(repo, '.git', 'index') };
}

function writeFiles(root: string, names: readonly string[]): void {
  for (const name of names) {
    const full = join(root, name);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, name === 'empty' ? '' : `${name}\n`, { mode: executable.has(name) ? 0o755 : 0o644 });
    utimesSync(full, 1_600_000_000, 1_600_000_000.25);
  }
}

function writeLink(root: string): readonly string[] {
  if (!posix) return paths;
  symlinkSync('dir/sub', join(root, 'link'));
  return [...paths, 'link'];
}

function commit(repo: string): string {
  const sha = withAmbientEnv(env, () => tryCommitAllLooseSync(repo, { message: 'files' }));
  assert.ok(sha !== undefined);
  return sha;
}

function restageAll(worktree: string, index: string): Buffer {
  rmSync(index);
  git(worktree, 'add', '-A');
  return readFileSync(index);
}

function decodeIndex(index: Buffer, format: ObjectFormat) {
  const oidLength = format === 'sha256' ? 32 : 20;
  const body = index.subarray(0, -oidLength);
  assert.deepEqual(index.subarray(-oidLength), createHash(format).update(body).digest());
  assert.equal(body.toString('latin1', 0, 4), 'DIRC');
  assert.equal(body.readUInt32BE(4), 2);
  const entries = [];
  let offset = 12;
  while (offset < body.length) {
    const start = offset;
    const flagsStart = start + 40 + oidLength;
    const nameEnd = body.indexOf(0, flagsStart + 2);
    assert.ok(nameEnd > flagsStart + 2);
    offset = start + Math.ceil((nameEnd + 1 - start) / 8) * 8;
    assert.deepEqual(body.subarray(nameEnd, offset), Buffer.alloc(offset - nameEnd));
    entries.push({
      path: body.toString('utf8', flagsStart + 2, nameEnd),
      mode: body.readUInt32BE(start + 24),
      stat: [0, 4, 8, 12, 16, 20, 28, 32, 36].map((field) => body.readUInt32BE(start + field)),
      oid: body.toString('hex', start + 40, flagsStart),
      flags: body.readUInt16BE(flagsStart),
    });
  }
  assert.equal(body.readUInt32BE(8), entries.length);
  return entries;
}

function expectedEntries(root: string, names: readonly string[], format: ObjectFormat) {
  return [...names].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))).map((path) => {
    const full = join(root, path);
    const st = lstatSync(full, { bigint: true });
    const link = st.isSymbolicLink();
    const content = link ? Buffer.from(readlinkSync(full)) : readFileSync(full);
    const second = 1_000_000_000n;
    return {
      path,
      mode: link ? 0o120000 : (posix && executable.has(path) ? 0o100755 : 0o100644),
      stat: [
        st.ctimeNs / second, st.ctimeNs % second, st.mtimeNs / second, st.mtimeNs % second,
        st.dev, st.ino, st.uid, st.gid, st.size,
      ].map((value) => Number(BigInt.asUintN(32, value))),
      oid: createHash(format).update(`blob ${content.length}\0`).update(content).digest('hex'),
      flags: Buffer.byteLength(path),
    };
  });
}

function assertEntries(index: Buffer, root: string, names: readonly string[], format: ObjectFormat = 'sha1'): void {
  assert.deepEqual(decodeIndex(index, format), expectedEntries(root, names, format));
}

test('explicit add, add -A, snapshot and commit write identical index bytes', async (t) => {
  assert.equal(new Set(paths.map((path) => Buffer.byteLength(path) % 8)).size, 8);
  const { repo, index } = makeRepo(t);
  writeFiles(repo, paths);

  git(repo, 'add', '--', ...paths);
  const added = readFileSync(index);
  assertEntries(added, repo, paths);
  assert.deepEqual(restageAll(repo, index), added);

  const snapshot = join(dirname(repo), 'snapshot.index');
  const tree = await withAmbientEnv(env, () => tryWriteSnapshotTreeAndIndexInProcess(repo, snapshot));
  assert.ok(tree !== undefined);
  assert.deepEqual(readFileSync(snapshot), added);

  rmSync(index);
  commit(repo);
  assert.deepEqual(readFileSync(index), added);
});

for (const format of ['sha1', 'sha256'] as const) {
  test(`commit writes ${format} width entries with file and symlink modes`, (t) => {
    const { repo, index } = makeRepo(t, format);
    writeFiles(repo, paths);
    const names = writeLink(repo);
    commit(repo);
    assertEntries(readFileSync(index), repo, names, format);
  });
}

test('linked worktree creation writes the same index bytes as add -A', (t) => {
  const { repo } = makeRepo(t);
  writeFiles(repo, paths);
  const names = writeLink(repo);
  const sha = commit(repo);
  const linked = join(dirname(repo), 'linked');
  git(repo, 'worktree', 'add', '-q', '--detach', linked, sha);

  const index = join(repo, '.git', 'worktrees', 'linked', 'index');
  const created = readFileSync(index);
  assertEntries(created, linked, names);
  assert.deepEqual(restageAll(linked, index), created);
});

test('checkout and fast-forward merge write the same index bytes as add -A', (t) => {
  const { repo, index } = makeRepo(t);
  const baseNames = paths.slice(0, 3);
  writeFiles(repo, baseNames);
  const base = commit(repo);
  writeFiles(repo, paths.slice(3));
  commit(repo);

  for (const step of [['merge', '--ff-only', '-q', 'main'], ['checkout', '-q', 'main']]) {
    git(repo, 'checkout', '-q', '--detach', base);
    assertEntries(readFileSync(index), repo, baseNames);
    git(repo, ...step);
    const written = readFileSync(index);
    assertEntries(written, repo, paths);
    assert.deepEqual(restageAll(repo, index), written);
  }
});

test('async explicit add writes the expected raw entries', async (t) => {
  const { repo, index } = makeRepo(t);
  writeFiles(repo, smallPaths);
  assert.equal(await withAmbientEnv(env, () => execGit(repo, ['add', '--', ...smallPaths])), '');
  assertEntries(readFileSync(index), repo, smallPaths);
});

test('sync and async explicit add write identical index bytes and preserve an earlier staged entry', async (t) => {
  const { repo, index } = makeRepo(t);
  writeFiles(repo, smallPaths);
  const addAsync = (...names: string[]) => withAmbientEnv(env, () => execGit(repo, ['add', '--', ...names]));

  git(repo, 'add', '--', 'a');
  const prior = readFileSync(index);
  assertEntries(prior, repo, ['a']);
  rmSync(index);
  assert.equal(await addAsync('a'), '');
  assert.deepEqual(readFileSync(index), prior);

  writeFileSync(join(repo, 'a'), 'changed after staging\n');
  const added = smallPaths.slice(1);
  git(repo, 'add', '--', ...added);
  const incremental = readFileSync(index);
  assert.deepEqual(decodeIndex(incremental, 'sha1'), [
    ...decodeIndex(prior, 'sha1'),
    ...expectedEntries(repo, added, 'sha1'),
  ]);

  writeFileSync(index, prior);
  assert.equal(await addAsync(...added), '');
  assert.deepEqual(readFileSync(index), incremental);
});

test('async linked worktree creation writes the expected raw entries and refuses an existing target', async (t) => {
  const { repo } = makeRepo(t);
  writeFiles(repo, smallPaths);
  if (posix) symlinkSync('a', join(repo, 'link'));
  const names = posix ? [...smallPaths, 'link'] : smallPaths;
  const sha = commit(repo);
  const linked = join(dirname(repo), 'linked');
  const addLinked = () => withAmbientEnv(env, () => tryAddLinkedWorktreeInProcess(repo, linked, null, sha));

  assert.equal(await addLinked(), true);
  const index = join(repo, '.git', 'worktrees', 'linked', 'index');
  const created = readFileSync(index);
  assertEntries(created, linked, names);
  assert.equal(await addLinked(), false);
  assert.deepEqual(readFileSync(index), created);
});

test('staging everything refuses a .gitignore and leaves the prior index bytes untouched', async (t) => {
  const { repo, index } = makeRepo(t);
  writeFiles(repo, ['a']);
  git(repo, 'add', '--', 'a');
  const prior = readFileSync(index);
  writeFileSync(join(repo, '.gitignore'), 'ignored\n');
  writeFileSync(join(repo, 'a'), 'changed\n');

  assert.equal(tryExecGitSyncInProcess(repo, ['add', '-A'], env), undefined);
  assert.equal(await withAmbientEnv(env, () => tryWriteSnapshotTreeAndIndexInProcess(repo, index)), undefined);
  assert.deepEqual(readFileSync(index), prior);

  rmSync(join(repo, '.gitignore'));
  git(repo, 'add', '-A');
  assertEntries(readFileSync(index), repo, ['a']);
});
