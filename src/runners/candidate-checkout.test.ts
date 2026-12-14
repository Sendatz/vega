import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join, relative } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { withCandidate, type Candidate, type CandidateInput } from './candidate.js';

for (const name of Object.keys(process.env)) {
  if (name.startsWith('GIT_')) delete process.env[name];
}
process.env['GIT_CONFIG_GLOBAL'] = '/dev/null';
process.env['GIT_CONFIG_NOSYSTEM'] = '1';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgSign=false', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

async function commit(cwd: string, files: Readonly<Record<string, string>>): Promise<string> {
  for (const [name, body] of Object.entries(files)) {
    await mkdir(dirname(join(cwd, name)), { recursive: true });
    await writeFile(join(cwd, name), body);
  }
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', 'c');
  return git(cwd, 'rev-parse', 'HEAD');
}

interface Fixture {
  readonly root: string;
  readonly repo: string;
  readonly cache: string;
  readonly base: string;
  readonly head: string;
  readonly input: CandidateInput;
}

async function fixture(t: TestContext): Promise<Fixture> {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await realpath(await mkdtemp(join(cacheRoot, 'candidate checkout test ')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'target repo');
  const cache = join(root, 'candidate cache');
  await mkdir(repo);
  git(repo, 'init', '-q', '-b', 'main');
  const base = await commit(repo, { 'a.txt': 'a\n', 'gone.txt': 'g\n' });
  git(repo, 'checkout', '-q', '-b', 'topic');
  git(repo, 'rm', '-q', 'gone.txt');
  const head = await commit(repo, { 'nested/b.txt': 'b\n' });
  git(repo, 'checkout', '-q', 'main');
  return { root, repo, cache, base, head, input: { repoRoot: repo, cacheRoot: cache, baseSha: base, headSha: head, trunkSha: base } };
}

async function makeDirty(repo: string): Promise<void> {
  await writeFile(join(repo, 'staged.txt'), 'staged\n');
  git(repo, 'add', 'staged.txt');
  await writeFile(join(repo, 'a.txt'), 'dirty\n');
  await writeFile(join(repo, 'untracked.txt'), 'untracked\n');
}

async function files(directory: string): Promise<Record<string, string>> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  const found: Record<string, string> = {};
  for (const entry of entries) {
    const path = join(entry.parentPath, entry.name);
    if (entry.isSymbolicLink()) found[relative(directory, path)] = `-> ${await readlink(path)}`;
    else if (entry.isFile()) found[relative(directory, path)] = (await readFile(path)).toString('base64');
  }
  return found;
}

async function snapshot(repo: string): Promise<unknown> {
  return {
    refs: git(repo, 'for-each-ref'),
    worktrees: git(repo, 'worktree', 'list', '--porcelain'),
    files: await files(repo),
  };
}

async function workingFiles(directory: string): Promise<Record<string, string>> {
  const all = await files(directory);
  return Object.fromEntries(Object.entries(all)
    .filter(([name]) => !name.startsWith('.git/'))
    .map(([name, body]) => [name, Buffer.from(body, 'base64').toString('utf8')]));
}

function assertCleanCheckout(c: Candidate): void {
  assert.equal(git(c.repoRoot, 'rev-parse', 'HEAD'), c.candidateSha);
  assert.equal(git(c.repoRoot, 'write-tree'), c.candidateTreeSha);
  assert.equal(git(c.repoRoot, 'status', '--porcelain', '--untracked-files=all', '--ignored'), '');
}

async function leftovers(cache: string): Promise<string[]> {
  return existsSync(cache) ? readdir(cache) : [];
}

test('leaves the candidate without a checkout unless materialize is requested', async (t) => {
  const { input } = await fixture(t);
  await withCandidate(input, async (c) => {
    assert.deepEqual(await readdir(c.repoRoot), ['.git']);
  });
});

test('materializes a fast-forward head without touching a dirty caller', async (t) => {
  const { repo, cache, base, head, input } = await fixture(t);
  await makeDirty(repo);
  const before = await snapshot(repo);
  let external = '';
  await withCandidate({ ...input, materialize: true }, async (c) => {
    external = c.repoRoot;
    assert.equal(dirname(c.repoRoot), cache);
    assert.deepEqual(
      { ...c, repoRoot: '' },
      { repoRoot: '', baseSha: base, headSha: head, trunkSha: base, candidateSha: head, candidateTreeSha: git(repo, 'rev-parse', `${head}^{tree}`), changedPaths: ['gone.txt', 'nested/b.txt'] },
    );
    assert.deepEqual(await workingFiles(c.repoRoot), { 'a.txt': 'a\n', 'nested/b.txt': 'b\n' });
    assertCleanCheckout(c);
  });
  assert.equal(existsSync(external), false);
  assert.deepEqual(await snapshot(repo), before);
});

test('materializes the merge of a diverged trunk and head without touching a dirty caller', async (t) => {
  const { repo, cache, head, input } = await fixture(t);
  const trunk = await commit(repo, { 'trunk.txt': 't\n' });
  await makeDirty(repo);
  const before = await snapshot(repo);
  await withCandidate({ ...input, trunkSha: trunk, materialize: true }, async (c) => {
    assert.equal(git(c.repoRoot, 'log', '-1', '--format=%P', c.candidateSha), `${trunk} ${head}`);
    assert.equal(c.candidateTreeSha, git(c.repoRoot, 'rev-parse', `${c.candidateSha}^{tree}`));
    assert.deepEqual(c.changedPaths, ['gone.txt', 'nested/b.txt']);
    assert.deepEqual(await workingFiles(c.repoRoot), { 'a.txt': 'a\n', 'nested/b.txt': 'b\n', 'trunk.txt': 't\n' });
    assertCleanCheckout(c);
  });
  assert.deepEqual(await leftovers(cache), []);
  assert.deepEqual(await snapshot(repo), before);
});

test('removes a materialized candidate when the callback throws', async (t) => {
  const { repo, cache, input } = await fixture(t);
  const before = await snapshot(repo);
  await assert.rejects(withCandidate({ ...input, materialize: true }, async (c) => {
    assert.equal(existsSync(join(c.repoRoot, 'nested', 'b.txt')), true);
    throw new Error('boom');
  }), /boom/);
  assert.deepEqual(await leftovers(cache), []);
  assert.deepEqual(await snapshot(repo), before);
});

test('refuses to materialize inside the target repository', async (t) => {
  const { repo, input } = await fixture(t);
  await makeDirty(repo);
  const before = await snapshot(repo);
  for (const cacheRoot of [repo, join(repo, 'cache'), join(repo, '.git', 'cache')]) {
    let calls = 0;
    await assert.rejects(withCandidate({ ...input, cacheRoot, materialize: true }, async () => { calls++; }), /outside the target/);
    assert.equal(calls, 0);
  }
  assert.deepEqual(await snapshot(repo), before);
});

test('gives identical parallel calls separate clean checkouts', async (t) => {
  const { repo, cache, head, input } = await fixture(t);
  const before = await snapshot(repo);
  let release = (): void => undefined;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  const roots: string[] = [];
  const use = async (c: Candidate): Promise<string> => {
    roots.push(c.repoRoot);
    if (roots.length === 2) release();
    await barrier;
    assertCleanCheckout(c);
    return c.candidateSha;
  };
  const materialized = { ...input, materialize: true } as const;
  assert.deepEqual(await Promise.all([withCandidate(materialized, use), withCandidate(materialized, use)]), [head, head]);
  assert.equal(new Set(roots).size, 2);
  assert.deepEqual(await leftovers(cache), []);
  assert.deepEqual(await snapshot(repo), before);
});

test('keeps receipt signing variables out of every Git child', { skip: process.platform === 'win32' }, async (t) => {
  const { root, input } = await fixture(t);
  const signing = ['SVEGA_SIGNING_KEY', 'SVEGA_VERIFIER_SIGNING_KEY', 'SVEGA_ROOT_SIGNING_KEY', 'SVEGA_EXPECTED_JSON', 'SVEGA_BEFORE_JSON'];
  const control = 'SVEGA_TEST_CONTROL';
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const bin = join(root, 'spy bin');
  const log = join(root, 'spy.log');
  await mkdir(bin);
  const probes = [...signing, control].map((name) => `[ -n "\${${name}+x}" ] && seen="$seen ${name}"`);
  await writeFile(join(bin, 'git'), ['#!/bin/sh', 'seen=', ...probes, `echo "$3$seen" >> '${log}'`, `exec '${realGit}' "$@"`, ''].join('\n'));
  await chmod(join(bin, 'git'), 0o755);
  const saved = new Map(['PATH', control, ...signing].map((name) => [name, process.env[name]]));
  t.after(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  for (const name of [control, ...signing]) process.env[name] = 'synthetic-marker';
  process.env['PATH'] = `${bin}${delimiter}${process.env['PATH'] ?? ''}`;

  await withCandidate({ ...input, materialize: true }, async () => undefined);

  const calls = (await readFile(log, 'utf8')).trim().split('\n');
  assert.ok(calls.some((call) => call.startsWith('reset ')));
  assert.deepEqual(calls.filter((call) => call.split(' ').slice(1).join(' ') !== control), []);
  for (const name of signing) assert.equal(process.env[name], 'synthetic-marker');
});
