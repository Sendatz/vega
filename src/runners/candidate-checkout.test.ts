import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative } from 'node:path';
import { test, type TestContext } from 'node:test';
import { copyTemplateDirSync, ensureDir, resolveCacheRoot } from '../core/cache.js';
import { tryExecGitSyncInProcess } from '../core/git.js';
import { withCandidate, type Candidate, type CandidateInput } from './candidate.js';

for (const name of Object.keys(process.env)) {
  if (name.startsWith('GIT_')) delete process.env[name];
}
process.env['GIT_CONFIG_GLOBAL'] = '/dev/null';
process.env['GIT_CONFIG_NOSYSTEM'] = '1';

function git(cwd: string, ...args: string[]): string {
  const full = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgSign=false', ...args];
  const fast = tryExecGitSyncInProcess(cwd, full);
  if (fast !== undefined) return fast.trim();
  return execFileSync('git', full, {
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

let cachedCheckoutTpl: { readonly dir: string; readonly base: string; readonly head: string } | undefined;

function getCheckoutTemplate(): { readonly dir: string; readonly base: string; readonly head: string } {
  if (cachedCheckoutTpl === undefined) {
    const tplRoot = realpathSync(mkdtempSync(join(tmpdir(), 'svega-cand-checkout-tpl-')));
    process.once('exit', () => {
      try { rmSync(tplRoot, { recursive: true, force: true }); } catch {}
    });
    const tplRepo = join(tplRoot, 'target repo');
    mkdirSync(join(tplRepo, 'nested'), { recursive: true });
    git(tplRepo, 'init', '--template=', '-q', '-b', 'main');
    writeFileSync(join(tplRepo, 'a.txt'), 'a\n');
    writeFileSync(join(tplRepo, 'gone.txt'), 'g\n');
    git(tplRepo, 'add', '-A');
    git(tplRepo, 'commit', '-q', '-m', 'c');
    const base = git(tplRepo, 'rev-parse', 'HEAD');
    git(tplRepo, 'checkout', '-q', '-b', 'topic');
    git(tplRepo, 'rm', '-q', 'gone.txt');
    mkdirSync(join(tplRepo, 'nested'), { recursive: true });
    writeFileSync(join(tplRepo, 'nested', 'b.txt'), 'b\n');
    git(tplRepo, 'add', '-A');
    git(tplRepo, 'commit', '-q', '-m', 'c');
    const head = git(tplRepo, 'rev-parse', 'HEAD');
    git(tplRepo, 'checkout', '-q', 'main');
    cachedCheckoutTpl = { dir: tplRepo, base, head };
  }
  return cachedCheckoutTpl;
}

async function fixture(t: TestContext): Promise<Fixture> {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await realpath(await mkdtemp(join(cacheRoot, 'candidate checkout test ')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'target repo');
  const cache = join(root, 'candidate cache');
  const tpl = getCheckoutTemplate();
  copyTemplateDirSync(tpl.dir, repo);
  return { root, repo, cache, base: tpl.base, head: tpl.head, input: { repoRoot: repo, cacheRoot: cache, baseSha: tpl.base, headSha: tpl.head, trunkSha: tpl.base } };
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
  return files(repo);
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

interface Blob { readonly body: string; readonly mode: '100644' | '120000' }
type Entry = string | Blob | { readonly gitlink: string } | Tree;
interface Tree { readonly [name: string]: Entry }

function isBlob(entry: Exclude<Entry, string>): entry is Blob {
  return typeof (entry as Partial<Blob>).mode === 'string';
}

function plumb(cwd: string, input: string | Buffer, ...args: string[]): string {
  return execFileSync('git', args, { cwd, input, encoding: 'utf8' }).trim();
}

function record(repo: string, entry: Entry): string {
  const blob = (body: string): string => plumb(repo, body, 'hash-object', '-w', '--stdin');
  if (typeof entry === 'string') return `100644 blob ${blob(entry)}`;
  if (isBlob(entry)) return `${entry.mode} blob ${blob(entry.body)}`;
  if (typeof entry['gitlink'] === 'string') return `160000 commit ${entry['gitlink']}`;
  return `040000 tree ${writeTree(repo, entry as Tree)}`;
}

function writeTree(repo: string, tree: Tree): string {
  const records = Object.entries(tree).map(([name, entry]) => `${record(repo, entry)}\t${name}\0`);
  return plumb(repo, records.join(''), 'mktree', '-z');
}

function commitOf(repo: string, parent: string, tree: string): string {
  return git(repo, 'commit-tree', tree, '-p', parent, '-m', 'tree');
}

async function aliases(directory: string, name: string, other: string): Promise<boolean> {
  const probe = await mkdtemp(join(directory, 'probe '));
  await writeFile(join(probe, name), '');
  const found = existsSync(join(probe, other));
  await rm(probe, { recursive: true });
  return found;
}

async function assertRejected(f: Fixture, headSha: string, message: RegExp): Promise<void> {
  await makeDirty(f.repo);
  const before = await snapshot(f.repo);
  let calls = 0;
  await assert.rejects(withCandidate({ ...f.input, headSha, materialize: true }, async () => { calls++; }), message);
  assert.equal(calls, 0);
  assert.deepEqual(await leftovers(f.cache), []);
  assert.deepEqual(await snapshot(f.repo), before);
}

const caseNames = ['Readme.txt', 'readme.txt'] as const;
const collisions: readonly { readonly name: string; readonly names: readonly [string, string]; readonly tree: Tree }[] = [
  { name: 'file case with distinct contents', names: caseNames, tree: { 'Readme.txt': 'upper\n', 'readme.txt': 'lowercase\n' } },
  { name: 'file case with equal-length contents', names: caseNames, tree: { 'Readme.txt': 'one\n', 'readme.txt': 'two\n' } },
  { name: 'file case with equal contents', names: caseNames, tree: { 'Readme.txt': 'same\n', 'readme.txt': 'same\n' } },
  { name: 'nested file case with equal contents', names: caseNames, tree: { dir: { 'Peer': 'same\n', 'peer': 'same\n' } } },
  { name: 'directory case with different peers', names: ['Dir', 'dir'], tree: { Dir: { one: '1\n' }, dir: { two: '2\n' } } },
  { name: 'directory case with equal peers', names: ['Dir', 'dir'], tree: { Dir: { same: 's\n' }, dir: { same: 's\n' } } },
  { name: 'directory and submodule case', names: ['Sub', 'sub'], tree: { Sub: { gitlink: '1'.repeat(40) }, sub: { file: 'f\n' } } },
  { name: 'Unicode composition with equal contents', names: ['é', 'é'], tree: { 'é': 'same\n', 'é': 'same\n' } },
  { name: 'Unicode directory composition', names: ['é', 'é'], tree: { 'é': { one: '1\n' }, 'é': { two: '2\n' } } },
];

for (const { name, names, tree } of collisions) {
  test(`materializes distinct files or nothing: ${name}`, async (t) => {
    const f = await fixture(t);
    const headSha = commitOf(f.repo, f.base, writeTree(f.repo, tree));
    if (await aliases(f.root, ...names)) return assertRejected(f, headSha, /materialize/);
    let calls = 0;
    await withCandidate({ ...f.input, headSha, materialize: true }, async (c) => {
      calls++;
      assertCleanCheckout(c);
    });
    assert.equal(calls, 1);
  });
}

test('materializes symlinks, submodules, equal peers and decomposed names as stored', async (t) => {
  const { repo, root, base, input } = await fixture(t);
  const outside = join(root, 'outside');
  await writeFile(outside, 'o\n');
  const link = (body: string): Blob => ({ body, mode: '120000' });
  const headSha = commitOf(repo, base, writeTree(repo, {
    one: { same: 's\n' }, two: { same: 's\n' }, 'é': 'd\n', 'sp ace\n"q"': 'q\n',
    first: link(outside), second: link(outside), dangling: link('missing'), module: { gitlink: base },
  }));
  await withCandidate({ ...input, headSha, materialize: true }, async (c) => {
    assert.equal(await readlink(join(c.repoRoot, 'first')), outside);
    assert.equal(await readlink(join(c.repoRoot, 'dangling')), 'missing');
    assert.deepEqual(await readdir(join(c.repoRoot, 'module')), []);
    assert.ok((await readdir(c.repoRoot)).includes('é'));
    assertCleanCheckout(c);
  });
});

test('handles a name that is not UTF-8 by its bytes', async (t) => {
  const { repo, root, base, input } = await fixture(t);
  const name = Buffer.from([0xff]);
  const probe = Buffer.concat([Buffer.from(`${root}/`), name]);
  const supported = await writeFile(probe, '').then(() => true, () => false);
  const blob = plumb(repo, 'x\n', 'hash-object', '-w', '--stdin');
  const tree = plumb(repo, Buffer.concat([Buffer.from(`100644 blob ${blob}\t`), name, Buffer.from('\0')]), 'mktree', '-z');
  const sha = commitOf(repo, base, tree);
  let calls = 0;
  const run = withCandidate({ ...input, headSha: sha, trunkSha: sha, materialize: true }, async () => { calls++; });
  if (supported) await run;
  else await assert.rejects(run);
  assert.equal(calls, supported ? 1 : 0);
});

test('refuses a checkout that is not clean', { skip: process.platform === 'win32' }, async (t) => {
  const f = await fixture(t);
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const bin = join(f.root, 'stray bin');
  await mkdir(bin);
  await writeFile(join(bin, 'git'), ['#!/bin/sh', `'${realGit}' "$@" || exit`, '[ "$3" != reset ] || : > stray', ''].join('\n'));
  await chmod(join(bin, 'git'), 0o755);
  const path = process.env['PATH'] ?? '';
  t.after(() => { process.env['PATH'] = path; });
  process.env['PATH'] = `${bin}${delimiter}${path}`;
  await assertRejected(f, f.head, /not clean/);
});
