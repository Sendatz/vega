import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { tryExecGitSyncInProcess } from '../core/git.js';
import { readArchitectureSources } from './architecture-sources.js';

function git(cwd: string, ...args: string[]): string {
  const full = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgSign=false', ...args];
  const fast = tryExecGitSyncInProcess(cwd, full);
  if (fast !== undefined) return fast.trim();
  return execFileSync('git', full, {
    cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}

const objectFormats = [['sha1', 40], ['sha256', 64]] as const;

async function repository(t: TestContext, format: 'sha1' | 'sha256' = 'sha1'): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), 'svega-architecture-sources-test-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  git(repo, 'init', '-q', `--object-format=${format}`);
  return repo;
}

async function write(repo: string, path: string, body: string): Promise<void> {
  await mkdir(dirname(join(repo, path)), { recursive: true });
  await writeFile(join(repo, path), body);
}

function commitAll(repo: string): string {
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'c');
  return git(repo, 'rev-parse', 'HEAD');
}

async function sourcesOf(repo: string, commit: string): Promise<Record<string, string>> {
  return Object.fromEntries(await readArchitectureSources(repo, commit));
}

async function dirtyState(repo: string, paths: readonly string[]): Promise<string[]> {
  return [
    git(repo, 'rev-parse', 'HEAD'),
    git(repo, 'status', '--porcelain', '--untracked-files=all'),
    git(repo, 'ls-files', '--stage'),
    ...await Promise.all(paths.map((path) => readFile(join(repo, path), 'utf8'))),
  ];
}

test('reads every committed source, including duplicate, UTF-8 and empty contents', async (t) => {
  const repo = await repository(t);
  const sources = {
    'src/first.ts': 'export const same = 1;\n',
    'src/second.ts': 'export const same = 1;\n',
    'src/utf8 é.ts': 'export const greeting = "héllo 日本語 🚀";\r\n',
    'src/empty.ts': '',
    'src/unterminated.js': 'export default 1;',
  };
  for (const [path, body] of Object.entries(sources)) await write(repo, path, body);
  await write(repo, 'README.md', 'docs\n');
  await write(repo, 'data.json', '{}\n');
  const commit = commitAll(repo);

  assert.deepEqual(await sourcesOf(repo, commit), sources);
});

test('reads each requested revision and leaves a dirty tree unchanged', async (t) => {
  const repo = await repository(t);
  await write(repo, 'edited.ts', 'first\n');
  await write(repo, 'removed.ts', 'removed\n');
  const first = commitAll(repo);
  await write(repo, 'edited.ts', 'second\n');
  await rm(join(repo, 'removed.ts'));
  await write(repo, 'added.ts', 'added\n');
  const second = commitAll(repo);
  await write(repo, 'edited.ts', 'unstaged\n');
  await write(repo, 'staged.ts', 'staged\n');
  git(repo, 'add', 'staged.ts');
  await rm(join(repo, 'added.ts'));
  await write(repo, 'untracked.ts', 'untracked\n');
  const dirtyPaths = ['edited.ts', 'staged.ts', 'untracked.ts'];
  const before = await dirtyState(repo, dirtyPaths);

  assert.deepEqual(await sourcesOf(repo, first), { 'edited.ts': 'first\n', 'removed.ts': 'removed\n' });
  assert.deepEqual(await sourcesOf(repo, second), { 'added.ts': 'added\n', 'edited.ts': 'second\n' });
  assert.deepEqual(await dirtyState(repo, dirtyPaths), before);
});

test('returns an empty map for a commit without sources', async (t) => {
  const repo = await repository(t);
  const empty = commitAll(repo);
  await write(repo, 'README.md', 'docs\n');
  const documented = commitAll(repo);
  await write(repo, 'untracked.ts', 'untracked\n');

  assert.deepEqual(await readArchitectureSources(repo, empty), new Map());
  assert.deepEqual(await readArchitectureSources(repo, documented), new Map());
});

test('rejects anything but a full commit id of an existing object', async (t) => {
  const repo = await repository(t);
  await write(repo, 'a.ts', 'a\n');
  const commit = commitAll(repo);

  for (const invalid of ['', 'HEAD', commit.slice(0, 7), commit.toUpperCase(), `${commit}^{tree}`]) {
    await assert.rejects(readArchitectureSources(repo, invalid), /Invalid commit id/, JSON.stringify(invalid));
  }
  await assert.rejects(readArchitectureSources(repo, '0'.repeat(40)), Error);
});

for (const [format, length] of objectFormats) {
  test(`accepts only the whole commit id in a ${format} repository`, async (t) => {
    const repo = await repository(t, format);
    await write(repo, 'a.ts', 'a\n');
    const commit = commitAll(repo);

    assert.match(commit, new RegExp(`^[0-9a-f]{${length}}$`));
    assert.deepEqual(await sourcesOf(repo, commit), { 'a.ts': 'a\n' });
    if (length > 40) await assert.rejects(readArchitectureSources(repo, commit.slice(0, 40)), /Invalid commit id/);
  });
}

for (const [format] of objectFormats) {
  test(`rejects full ids of trees, blobs and annotated tags in a ${format} repository`, async (t) => {
    const repo = await repository(t, format);
    await write(repo, 'a.ts', 'a\n');
    const commit = commitAll(repo);
    git(repo, 'tag', '-a', '-m', 'release', 'v1', commit);
    const ids = {
      tree: git(repo, 'rev-parse', `${commit}^{tree}`),
      blob: git(repo, 'rev-parse', `${commit}:a.ts`),
      tag: git(repo, 'rev-parse', 'refs/tags/v1'),
    };

    for (const [type, id] of Object.entries(ids)) {
      assert.match(id, /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
      assert.equal(git(repo, 'cat-file', '-t', id), type);
      await assert.rejects(readArchitectureSources(repo, id), /Invalid commit id/, type);
    }
    assert.deepEqual(await sourcesOf(repo, commit), { 'a.ts': 'a\n' });
  });
}

test('keeps a read failure after the commit is verified', async (t) => {
  const repo = await repository(t);
  await write(repo, 'a.ts', 'a\n');
  const commit = commitAll(repo);
  const tree = git(repo, 'rev-parse', `${commit}^{tree}`);
  await rm(join(repo, '.git', 'objects', tree.slice(0, 2), tree.slice(2)));

  await assert.rejects(readArchitectureSources(repo, commit), (error: Error) => !/Invalid commit id/.test(error.message));
});
