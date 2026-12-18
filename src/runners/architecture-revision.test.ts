import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { tryExecGitSyncInProcess } from '../core/git.js';
import { resolveArchitectureCommit } from './architecture-revision.js';

function git(cwd: string, ...args: string[]): string {
  const full = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgSign=false', '-c', 'tag.gpgSign=false', ...args];
  const fast = tryExecGitSyncInProcess(cwd, full);
  if (fast !== undefined) return fast.trim();
  return execFileSync('git', full, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

async function commit(repo: string, body: string): Promise<string> {
  await writeFile(join(repo, 'a.txt'), body);
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-q', '-m', body);
  return git(repo, 'rev-parse', 'HEAD');
}

async function fixture(t: TestContext, objectFormat = 'sha1'): Promise<{ repo: string; base: string; head: string }> {
  const repo = await mkdtemp(join(tmpdir(), 'svega-architecture-revision-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  git(repo, 'init', '-q', '-b', 'main', `--object-format=${objectFormat}`);
  const base = await commit(repo, 'base\n');
  git(repo, 'checkout', '-q', '-b', 'topic');
  const head = await commit(repo, 'head\n');
  git(repo, 'checkout', '-q', 'main');
  return { repo, base, head };
}

async function snapshot(repo: string): Promise<string[]> {
  return [
    git(repo, '--no-optional-locks', 'status', '--porcelain=v1', '-uall'),
    git(repo, 'for-each-ref'),
    git(repo, 'symbolic-ref', 'HEAD'),
    (await readFile(join(repo, '.git', 'index'))).toString('base64'),
    await readFile(join(repo, 'a.txt'), 'utf8'),
    await readFile(join(repo, 'untracked.txt'), 'utf8'),
  ];
}

test('resolves branches, tags and commit IDs to full commit IDs', async (t) => {
  const { repo, base, head } = await fixture(t);
  git(repo, 'tag', 'light', base);
  git(repo, 'tag', '-a', 'annotated', '-m', 'annotated', head);

  assert.equal(await resolveArchitectureCommit(repo, 'main'), base);
  assert.equal(await resolveArchitectureCommit(repo, 'topic'), head);
  assert.equal(await resolveArchitectureCommit(repo, 'light'), base);
  assert.equal(await resolveArchitectureCommit(repo, 'annotated'), head);
  assert.equal(await resolveArchitectureCommit(repo, head.slice(0, 12)), head);
});

test('resolves a full 64 character commit ID in a SHA-256 repository', async (t) => {
  const { repo, head } = await fixture(t, 'sha256');

  assert.equal(head.length, 64);
  assert.equal(await resolveArchitectureCommit(repo, 'topic'), head);
});

test('rejects names that do not identify a commit', async (t) => {
  const { repo } = await fixture(t);
  const blob = git(repo, 'rev-parse', 'main:a.txt');

  await assert.rejects(resolveArchitectureCommit(repo, 'no-such-branch'), /rev-parse/);
  await assert.rejects(resolveArchitectureCommit(repo, blob), /rev-parse/);
});

test('rejects empty and option-like revisions before running git', async () => {
  const missing = join(tmpdir(), 'svega-architecture-revision-missing', 'repo');

  for (const rev of ['', '-', '--all', '--output=owned']) {
    await assert.rejects(resolveArchitectureCommit(missing, rev), { message: `Invalid git revision "${rev}"` });
  }
});

test('leaves a dirty working tree, index and refs unchanged', async (t) => {
  const { repo, head } = await fixture(t);
  await writeFile(join(repo, 'a.txt'), 'staged\n');
  git(repo, 'add', 'a.txt');
  await writeFile(join(repo, 'a.txt'), 'unstaged\n');
  await writeFile(join(repo, 'untracked.txt'), 'untracked\n');
  const before = await snapshot(repo);

  assert.equal(await resolveArchitectureCommit(repo, 'topic'), head);
  await assert.rejects(resolveArchitectureCommit(repo, 'no-such-branch'), /rev-parse/);

  assert.deepEqual(await snapshot(repo), before);
});

test('rejects a tree path even when a file name ends in the commit peel suffix', async (t) => {
  const { repo } = await fixture(t);
  await writeFile(join(repo, 'file^{commit}'), 'literal\n');
  git(repo, 'add', 'file^{commit}');
  git(repo, 'commit', '-q', '-m', 'literal');

  await assert.rejects(resolveArchitectureCommit(repo, 'HEAD:file'), /rev-parse/);

  await writeFile(join(repo, 'file'), 'plain\n');
  git(repo, 'add', 'file');
  git(repo, 'commit', '-q', '-m', 'plain');

  await assert.rejects(resolveArchitectureCommit(repo, 'HEAD:file'), /rev-parse/);
});

test('resolves symbolic refs and annotated tags of tags to commits', async (t) => {
  const { repo, base, head } = await fixture(t);
  git(repo, 'tag', '-a', 'inner', '-m', 'inner', head);
  git(repo, 'tag', '-a', 'outer', '-m', 'outer', 'inner');
  git(repo, 'symbolic-ref', 'refs/heads/alias', 'refs/heads/topic');

  assert.equal(await resolveArchitectureCommit(repo, 'HEAD'), base);
  assert.equal(await resolveArchitectureCommit(repo, 'alias'), head);
  assert.equal(await resolveArchitectureCommit(repo, 'outer'), head);
});
