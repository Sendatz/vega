import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { readCommittedSources } from './committed-sources.js';
import { tryExecGitSyncInProcess } from './git.js';

function git(cwd: string, args: readonly string[], input?: string | Buffer): string {
  const full = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgSign=false', ...args];
  if (input === undefined) {
    const fast = tryExecGitSyncInProcess(cwd, full);
    if (fast !== undefined) return fast.trim();
  }
  return execFileSync('git', full, {
    cwd, encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}

async function repository(t: TestContext, ...initArgs: string[]): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), 'svega-committed-sources-test-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  git(repo, ['init', '-q', ...initArgs]);
  git(repo, ['config', 'core.fileMode', 'true']);
  git(repo, ['config', 'core.symlinks', 'true']);
  return repo;
}

async function write(repo: string, path: string, body: string | Buffer): Promise<void> {
  await mkdir(dirname(join(repo, path)), { recursive: true });
  await writeFile(join(repo, path), body);
}

function commitAll(repo: string): string {
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '--allow-empty', '-m', 'c']);
  return git(repo, ['rev-parse', 'HEAD']);
}

async function read(repo: string, sha: string, files: readonly string[]): Promise<Record<string, string>> {
  return Object.fromEntries(await readCommittedSources(repo, sha, files));
}

test('returns exact committed contents for special paths, executables and duplicates', async (t) => {
  const repo = await repository(t);
  const sources = {
    'plain.ts': 'export const a = 1;\r\n\r\n',
    'no-newline.ts': '﻿export const bom = 1;',
    'empty.ts': '',
    'run.ts': '#!/usr/bin/env node\n',
    'src/with space/a b.ts': 'space\n',
    'src/日本 語/plain.ts': 'sibling unicode\n',
    'src/co:lon.ts': 'colon\n',
    'src/with\ttab.ts': 'tab\n',
    'src/with\nline.ts': 'line\n',
    '-option.ts': 'option\n',
    ':(glob)*.ts': 'pathspec\n',
  };
  for (const [path, body] of Object.entries(sources)) await write(repo, path, body);
  await chmod(join(repo, 'run.ts'), 0o755);
  const sha = commitAll(repo);
  assert.match(git(repo, ['ls-tree', sha, '--', 'run.ts']), /^100755 /);

  const paths = Object.keys(sources);
  assert.deepEqual(await read(repo, sha, [...paths, ...paths]), sources);
  assert.deepEqual(await read(join(repo, 'src'), sha, ['plain.ts']), { 'plain.ts': sources['plain.ts'] });
});

test('ignores worktree, index and later commits and leaves them untouched', async (t) => {
  const repo = await repository(t);
  await write(repo, 'modified.ts', 'base\n');
  await write(repo, 'staged.ts', 'base staged\n');
  await write(repo, 'deleted.ts', 'still in base\n');
  const base = commitAll(repo);
  await rm(join(repo, 'deleted.ts'));
  await write(repo, 'later.ts', 'later\n');
  const later = commitAll(repo);
  await write(repo, 'modified.ts', 'dirty\n');
  await write(repo, 'staged.ts', 'dirty staged\n');
  git(repo, ['add', 'staged.ts']);
  await write(repo, 'untracked.ts', 'untracked\n');
  const before = git(repo, ['status', '--porcelain=v1']);
  const files = ['modified.ts', 'staged.ts', 'deleted.ts', 'later.ts', 'untracked.ts'];

  assert.deepEqual(await read(repo, base, files), {
    'modified.ts': 'base\n', 'staged.ts': 'base staged\n', 'deleted.ts': 'still in base\n',
  });
  assert.deepEqual(await read(repo, later, files), {
    'modified.ts': 'base\n', 'staged.ts': 'base staged\n', 'later.ts': 'later\n',
  });
  assert.equal(git(repo, ['status', '--porcelain=v1']), before);
});

test('omits symlinks, submodules, directories and inexact names', async (t) => {
  const repo = await repository(t);
  await write(repo, 'src/real.ts', 'real\n');
  await symlink('src/real.ts', join(repo, 'link.ts'));
  git(repo, ['add', '-A']);
  const first = commitAll(repo);
  git(repo, ['update-index', '--add', '--cacheinfo', `160000,${first},module.ts`]);
  git(repo, ['commit', '-q', '-m', 'submodule']);
  const sha = git(repo, ['rev-parse', 'HEAD']);

  const files = ['link.ts', 'module.ts', 'src', 'real.ts', './src/real.ts', 'src/../src/real.ts', 'SRC/real.ts', 'src/*.ts', 'absent.ts', ''];
  assert.deepEqual(await read(repo, sha, files), {});
  assert.deepEqual(await read(repo, sha, []), {});
});

test('rejects anything but the full id of a present commit', async (t) => {
  const repo = await repository(t);
  await write(repo, 'a.ts', 'a\n');
  const sha = commitAll(repo);
  git(repo, ['tag', '-a', '-m', 'tag', 'v1']);
  const branch = git(repo, ['symbolic-ref', '--short', 'HEAD']);
  const invalid = [
    'HEAD', branch, 'v1', '', sha.slice(0, 12), sha.toUpperCase(), `${sha}^{commit}`, `${sha}\n`, `--${sha}`,
    '0'.repeat(40), '0'.repeat(64),
    git(repo, ['rev-parse', 'v1']),
    git(repo, ['rev-parse', `${sha}^{tree}`]),
    git(repo, ['rev-parse', `${sha}:a.ts`]),
  ];
  for (const id of invalid) {
    await assert.rejects(readCommittedSources(repo, id, ['a.ts']), id);
    await assert.rejects(readCommittedSources(repo, id, []), id);
  }
});

test('requires all 64 characters in a SHA-256 repository', async (t) => {
  const repo = await repository(t, '--object-format=sha256');
  await write(repo, 'a.ts', 'a\n');
  const sha = commitAll(repo);

  assert.equal(sha.length, 64);
  assert.deepEqual(await read(repo, sha, ['a.ts']), { 'a.ts': 'a\n' });
  await assert.rejects(readCommittedSources(repo, sha.slice(0, 40), ['a.ts']));
});

test('reads the pinned objects even when replace refs exist', async (t) => {
  const repo = await repository(t);
  await write(repo, 'a.ts', 'original\n');
  const sha = commitAll(repo);
  await write(repo, 'a.ts', 'replacement\n');
  const other = commitAll(repo);
  git(repo, ['replace', sha, other]);

  assert.deepEqual(await read(repo, sha, ['a.ts']), { 'a.ts': 'original\n' });
});

test('throws when a blob cannot be read exactly', async (t) => {
  const repo = await repository(t);
  await write(repo, 'binary.ts', Buffer.from([0x61, 0xff, 0x0a]));
  await write(repo, 'gone.ts', 'gone\n');
  await write(repo, 'kept.ts', 'kept\n');
  const sha = commitAll(repo);
  const object = git(repo, ['rev-parse', `${sha}:gone.ts`]);
  await rm(join(repo, '.git', 'objects', object.slice(0, 2), object.slice(2)), { force: true });

  await assert.rejects(readCommittedSources(repo, sha, ['binary.ts']), /binary\.ts/);
  await assert.rejects(readCommittedSources(repo, sha, ['kept.ts', 'gone.ts']));
  await assert.rejects(readCommittedSources(repo, sha, ['bad�.ts']), /bad/);
  assert.deepEqual(await read(repo, sha, ['kept.ts']), { 'kept.ts': 'kept\n' });
});
