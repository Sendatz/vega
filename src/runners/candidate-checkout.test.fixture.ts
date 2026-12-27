import assert from 'node:assert/strict';

import { execFileSync } from 'node:child_process';

import { createHash } from 'node:crypto';

import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';

import { mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, writeFile } from 'node:fs/promises';

import { tmpdir } from 'node:os';

import { dirname, join, relative } from 'node:path';

import type { TestContext } from 'node:test';

import { deflateSync } from 'node:zlib';

import { copyTemplateDirSync, ensureDir, resolveCacheRoot } from '../core/cache.js';

import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from '../core/git-operations.test.fixture.js';

import { withCandidate, type Candidate, type CandidateInput } from './candidate.js';

const savedCheckoutGitEnv: Record<string, string | undefined> = {};

export function enterCandidateCheckoutGitEnv(): void {

  for (const name of Object.keys(process.env)) {

    if (name.startsWith('GIT_')) {

      savedCheckoutGitEnv[name] = process.env[name];

      delete process.env[name];

    }

  }

  savedCheckoutGitEnv.GIT_CONFIG_GLOBAL ??= process.env['GIT_CONFIG_GLOBAL'];

  savedCheckoutGitEnv.GIT_CONFIG_NOSYSTEM ??= process.env['GIT_CONFIG_NOSYSTEM'];

  process.env['GIT_CONFIG_GLOBAL'] = '/dev/null';

  process.env['GIT_CONFIG_NOSYSTEM'] = '1';

  process.env['GIT_ATTR_NOSYSTEM'] = '1';

}

export function leaveCandidateCheckoutGitEnv(): void {

  for (const name of Object.keys(process.env)) {

    if (name.startsWith('GIT_')) delete process.env[name];

  }

  for (const [k, v] of Object.entries(savedCheckoutGitEnv)) {

    if (v !== undefined) process.env[k] = v;

  }

}

export function git(cwd: string, ...args: string[]): string {
  const full = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgSign=false', ...args];
  const fast = tryExecGitSyncInProcess(cwd, full);
  if (fast !== undefined) return fast.trim();
  return execFileSync('git', full, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

export async function commit(cwd: string, files: Readonly<Record<string, string>>): Promise<string> {
  for (const [name, body] of Object.entries(files)) {
    await mkdir(dirname(join(cwd, name)), { recursive: true });
    await writeFile(join(cwd, name), body);
  }
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', 'c');
  return git(cwd, 'rev-parse', 'HEAD');
}

export interface Fixture {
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

export async function fixture(t: TestContext): Promise<Fixture> {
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

export async function makeDirty(repo: string): Promise<void> {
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
    const key = relative(directory, path).replaceAll('\\', '/');
    if (entry.isSymbolicLink()) found[key] = `-> ${await readlink(path)}`;
    else if (entry.isFile()) found[key] = (await readFile(path)).toString('base64');
  }
  return found;
}

export async function snapshot(repo: string): Promise<unknown> {
  return files(repo);
}

export async function workingFiles(directory: string): Promise<Record<string, string>> {
  const all = await files(directory);
  return Object.fromEntries(Object.entries(all)
    .filter(([name]) => !name.startsWith('.git/'))
    .map(([name, body]) => [name, Buffer.from(body, 'base64').toString('utf8')]));
}

export function assertCleanCheckout(c: Candidate): void {
  assert.equal(git(c.repoRoot, 'rev-parse', 'HEAD'), c.candidateSha);
  assert.equal(git(c.repoRoot, 'write-tree'), c.candidateTreeSha);
  assert.equal(git(c.repoRoot, 'status', '--porcelain', '--untracked-files=all', '--ignored'), '');
}

export async function leftovers(cache: string): Promise<string[]> {
  return existsSync(cache) ? readdir(cache) : [];
}

export interface Blob { readonly body: string; readonly mode: '100644' | '120000' }

export type Entry = string | Blob | { readonly gitlink: string } | Tree;

export interface Tree { readonly [name: string]: Entry }

function isBlob(entry: Exclude<Entry, string>): entry is Blob {
  return typeof (entry as Partial<Blob>).mode === 'string';
}

export function writeLooseObjectRaw(repo: string, payload: Buffer): string {

  const oid = createHash('sha1').update(payload).digest('hex');

  const dir = join(repo, '.git', 'objects', oid.slice(0, 2));

  const file = join(dir, oid.slice(2));

  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) {

    mkdirSync(dir, { recursive: true });

    writeFileSync(file, deflateSync(payload));

  }

  return oid;

}

export function writeLooseBlob(repo: string, body: string | Buffer): string {

  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');

  return writeLooseObjectRaw(repo, Buffer.concat([Buffer.from(`blob ${buf.length}\0`, 'latin1'), buf]));

}

export function writeRawTreeEntries(repo: string, entries: readonly { readonly mode: string; readonly name: Buffer; readonly oid: string }[]): string {

  const sorted = [...entries].sort((a, b) => {

    const ka = a.mode === '40000' || a.mode === '040000' ? Buffer.concat([a.name, Buffer.from('/')]) : a.name;

    const kb = b.mode === '40000' || b.mode === '040000' ? Buffer.concat([b.name, Buffer.from('/')]) : b.name;

    return Buffer.compare(ka, kb);

  });

  const chunks = sorted.map((e) => {

    const normMode = e.mode === '040000' ? '40000' : e.mode;

    return Buffer.concat([Buffer.from(`${normMode} `, 'latin1'), e.name, Buffer.from([0]), Buffer.from(e.oid, 'hex')]);

  });

  const body = Buffer.concat(chunks);

  return writeLooseObjectRaw(repo, Buffer.concat([Buffer.from(`tree ${body.length}\0`, 'latin1'), body]));

}

export function writeTree(repo: string, tree: Tree): string {

  const entries = Object.entries(tree).map(([name, entry]) => {

    const nameBuf = Buffer.from(name, 'utf8');

    if (typeof entry === 'string') return { mode: '100644', name: nameBuf, oid: writeLooseBlob(repo, entry) };

    if (isBlob(entry)) return { mode: entry.mode, name: nameBuf, oid: writeLooseBlob(repo, entry.body) };

    if (typeof entry['gitlink'] === 'string') return { mode: '160000', name: nameBuf, oid: entry['gitlink'] };

    return { mode: '40000', name: nameBuf, oid: writeTree(repo, entry as Tree) };

  });

  return writeRawTreeEntries(repo, entries);

}

export function commitOf(repo: string, parent: string, tree: string): string {
  return git(repo, 'commit-tree', tree, '-p', parent, '-m', 'tree');
}

export async function aliases(directory: string, name: string, other: string): Promise<boolean> {
  const probe = await mkdtemp(join(directory, 'probe '));
  await writeFile(join(probe, name), '');
  const found = existsSync(join(probe, other));
  await rm(probe, { recursive: true });
  return found;
}

export async function assertRejected(f: Fixture, headSha: string, message: RegExp): Promise<void> {
  await makeDirty(f.repo);
  const before = await snapshot(f.repo);
  let calls = 0;
  await assert.rejects(withCandidate({ ...f.input, headSha, materialize: true }, async () => { calls++; }), message);
  assert.equal(calls, 0);
  assert.deepEqual(await leftovers(f.cache), []);
  assert.deepEqual(await snapshot(f.repo), before);
}

const caseNames = ['Readme.txt', 'readme.txt'] as const;

export const collisions: readonly { readonly name: string; readonly names: readonly [string, string]; readonly tree: Tree }[] = [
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
