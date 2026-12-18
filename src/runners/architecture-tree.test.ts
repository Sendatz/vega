import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { tryExecGitSyncInProcess } from '../core/git.js';
import { listArchitectureBlobs } from './architecture-tree.js';

function git(cwd: string, ...args: string[]): string {
  const full = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgSign=false', ...args];
  const fast = tryExecGitSyncInProcess(cwd, full);
  if (fast !== undefined) return fast.trim();
  return execFileSync('git', full, {
    cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}

async function repository(t: TestContext, ...initArgs: string[]): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), 'svega-architecture-tree-test-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  git(repo, 'init', '-q', ...initArgs);
  git(repo, 'config', 'core.fileMode', 'true');
  git(repo, 'config', 'core.symlinks', 'true');
  return repo;
}

async function write(repo: string, path: string, body: string): Promise<void> {
  await mkdir(dirname(join(repo, path)), { recursive: true });
  await writeFile(join(repo, path), body);
}

function commitAll(repo: string): string {
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'c');
  return git(repo, 'rev-parse', 'HEAD');
}

async function blobsOf(repo: string, commit: string): Promise<{ path: string; object: string }[]> {
  return [...await listArchitectureBlobs(repo, commit)].sort((a, b) => (a.path < b.path ? -1 : 1));
}

function expected(repo: string, files: Readonly<Record<string, string>>): { path: string; object: string }[] {
  return Object.entries(files)
    .map(([path, body]) => ({ path, object: execFileSync('git', ['hash-object', '--stdin'], { cwd: repo, input: body, encoding: 'utf8' }).trim() }))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
}

test('lists committed source blobs with nested, tab and LF paths intact', async (t) => {
  const repo = await repository(t);
  const sources = {
    'root.ts': 'root\n',
    'src/deep/er/nested.tsx': 'nested\n',
    'src/with\ttab.js': 'tab\n',
    'src/with\nfeed.mjs': 'feed\n',
    'src/with space "quoted" é.cts': 'quoted\n',
  };
  for (const [path, body] of Object.entries(sources)) await write(repo, path, body);
  const commit = commitAll(repo);

  assert.deepEqual(await blobsOf(repo, commit), expected(repo, sources));
});

test('keeps regular and executable files and drops symlinks, gitlinks and non-source files', async (t) => {
  const repo = await repository(t);
  await write(repo, 'plain.ts', 'plain\n');
  await write(repo, 'run.js', 'run\n');
  await chmod(join(repo, 'run.js'), 0o755);
  await write(repo, 'README.md', 'docs\n');
  await write(repo, 'data.json', '{}\n');
  await symlink('plain.ts', join(repo, 'link.ts'));
  const first = commitAll(repo);
  git(repo, 'update-index', '--add', '--cacheinfo', `160000,${first},vendor.ts`);
  git(repo, 'commit', '-q', '-m', 'gitlink');
  const commit = git(repo, 'rev-parse', 'HEAD');
  assert.deepEqual(
    git(repo, 'ls-tree', '-r', commit, '--', 'link.ts', 'run.js', 'vendor.ts').split('\n').map((line) => line.slice(0, 6)),
    ['120000', '100755', '160000'],
  );

  assert.deepEqual(await blobsOf(repo, commit), expected(repo, { 'plain.ts': 'plain\n', 'run.js': 'run\n' }));
});

test('reads the committed snapshot, not the index or the working tree', async (t) => {
  const repo = await repository(t);
  await write(repo, 'src/edited.ts', 'before\n');
  await write(repo, 'src/removed.ts', 'removed\n');
  const commit = commitAll(repo);
  await write(repo, 'src/edited.ts', 'after\n');
  await rm(join(repo, 'src/removed.ts'));
  await write(repo, 'src/staged.ts', 'staged\n');
  git(repo, 'add', '-A');
  await write(repo, 'src/untracked.ts', 'untracked\n');

  assert.deepEqual(await blobsOf(repo, commit), expected(repo, { 'src/edited.ts': 'before\n', 'src/removed.ts': 'removed\n' }));
});

test('lists the whole tree with repository-relative paths when given a subdirectory', async (t) => {
  const repo = await repository(t);
  await write(repo, 'top.ts', 'top\n');
  await write(repo, 'src/inner.ts', 'inner\n');
  const commit = commitAll(repo);

  assert.deepEqual(await blobsOf(join(repo, 'src'), commit), expected(repo, { 'top.ts': 'top\n', 'src/inner.ts': 'inner\n' }));
});

test('accepts a 64 character object id from a sha256 repository', async (t) => {
  const repo = await repository(t, '--object-format=sha256');
  await write(repo, 'a.ts', 'a\n');
  const commit = commitAll(repo);
  assert.equal(commit.length, 64);

  assert.deepEqual(await blobsOf(repo, commit), expected(repo, { 'a.ts': 'a\n' }));
});

test('rejects anything but a full lowercase commit id before touching the repository', async () => {
  const missing = join(tmpdir(), 'svega-architecture-tree-test-missing', 'repo');
  const invalid = [
    '', 'HEAD', 'main', '--output=x', 'a'.repeat(7), 'a'.repeat(39), 'a'.repeat(41), 'a'.repeat(63), 'a'.repeat(65),
    'A'.repeat(40), 'g'.repeat(40), `${'a'.repeat(40)}\n`, ` ${'a'.repeat(40)}`, `${'a'.repeat(40)}^{tree}`,
  ];
  for (const commit of invalid) {
    await assert.rejects(listArchitectureBlobs(missing, commit), /Invalid commit id/, JSON.stringify(commit));
  }
  await assert.rejects(listArchitectureBlobs(missing, 'a'.repeat(40)), { code: 'ENOENT' });
});
