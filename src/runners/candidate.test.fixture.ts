import assert from 'node:assert/strict';

import { execFileSync } from 'node:child_process';

import { createHash } from 'node:crypto';

import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';

import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';

import { tmpdir } from 'node:os';

import { dirname, join } from 'node:path';

import type { TestContext } from 'node:test';

import { deflateSync } from 'node:zlib';

import { copyTemplateDirSync, ensureDir, resolveCacheRoot } from '../core/cache.js';

import { tryCommitAllLooseSync } from '../core/git.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from '../core/git-reset-paths.test.fixture.js';

import { withCandidate, type CandidateInput } from './candidate.js';

const savedCandidateGitEnv: Record<string, string | undefined> = {};

export function enterCandidateGitEnv(): void {

  for (const key of ['GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_ATTR_NOSYSTEM']) {

    savedCandidateGitEnv[key] = process.env[key];

  }

  process.env.GIT_CONFIG_NOSYSTEM = '1';

  process.env.GIT_CONFIG_GLOBAL = '/dev/null';

  process.env.GIT_ATTR_NOSYSTEM = '1';

}

export function leaveCandidateGitEnv(): void {

  for (const [k, v] of Object.entries(savedCandidateGitEnv)) {

    if (v === undefined) delete process.env[k];

    else process.env[k] = v;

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
  const fast = tryCommitAllLooseSync(cwd, { message: 'c', allowEmpty: true, authorName: 't', authorEmail: 't@example.invalid' });
  if (fast !== undefined) return fast;
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '--allow-empty', '-m', 'c');
  return git(cwd, 'rev-parse', 'HEAD');
}

let cachedCandidateTestTpl: { readonly dir: string; readonly base: string; readonly head: string } | undefined;

function getCandidateTestTemplate(): { readonly dir: string; readonly base: string; readonly head: string } {
  if (cachedCandidateTestTpl === undefined) {
    const tplRoot = realpathSync(mkdtempSync(join(tmpdir(), 'svega-cand-test-tpl-')));
    process.once('exit', () => {
      try {
        rmSync(tplRoot, { recursive: true, force: true });
      } catch {}
    });
    const tplRepo = join(tplRoot, 'Repo');
    mkdirSync(tplRepo);
    git(tplRepo, 'init', '--template=', '-q', '-b', 'main');
    writeFileSync(join(tplRepo, 'a.txt'), 'a\n');
    git(tplRepo, 'add', '-A');
    git(tplRepo, 'commit', '-q', '--allow-empty', '-m', 'c');
    const base = git(tplRepo, 'rev-parse', 'HEAD');
    git(tplRepo, 'checkout', '-q', '-b', 'topic');
    writeFileSync(join(tplRepo, 'b.txt'), 'b\n');
    git(tplRepo, 'add', '-A');
    git(tplRepo, 'commit', '-q', '--allow-empty', '-m', 'c');
    const head = git(tplRepo, 'rev-parse', 'HEAD');
    git(tplRepo, 'checkout', '-q', 'main');
    cachedCandidateTestTpl = { dir: tplRepo, base, head };
  }
  return cachedCandidateTestTpl;
}

export async function fixture(t: TestContext): Promise<{ root: string; repo: string; cache: string; base: string; head: string; input: CandidateInput }> {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await realpath(await mkdtemp(join(cacheRoot, 'svega-candidate-test-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'Repo');
  const cache = join(root, 'cache');
  const tpl = getCandidateTestTemplate();
  copyTemplateDirSync(tpl.dir, repo);
  return { root, repo, cache, base: tpl.base, head: tpl.head, input: { repoRoot: repo, cacheRoot: cache, baseSha: tpl.base, headSha: tpl.head, trunkSha: tpl.base } };
}

export async function snapshot(repo: string): Promise<string> {
  const hash = createHash('sha256');
  const walk = (dir: string, relPrefix: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const rel = relPrefix === '' ? name : `${relPrefix}/${name}`;
      const full = join(dir, name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        hash.update(`L:${rel}:${readlinkSync(full)}\0`);
      } else if (st.isDirectory()) {
        hash.update(`D:${rel}\0`);
        walk(full, rel);
      } else if (st.isFile()) {
        hash.update(`F:${rel}:${st.mode & 0o777}\0`);
        hash.update(readFileSync(full));
        hash.update('\0');
      }
    }
  };
  walk(repo, '');
  return hash.digest('hex');
}

export async function rejectsWithoutUse(input: CandidateInput, message: RegExp): Promise<void> {
  let calls = 0;
  await assert.rejects(withCandidate(input, async () => { calls++; }), message);
  assert.equal(calls, 0);
}

export async function leftovers(cache: string): Promise<string[]> {
  return existsSync(cache) ? readdir(cache) : [];
}

export async function withGraft(repo: string, child: string, parent: string, verify: () => Promise<void>): Promise<void> {
  const grafts = join(repo, '.git', 'info', 'grafts');
  await ensureDir(dirname(grafts));
  const entry = `${child} ${parent}\n`;
  await writeFile(grafts, entry);
  assert.equal(git(repo, 'rev-parse', `${child}^1`), parent);
  const before = await snapshot(repo);
  await verify();
  assert.equal(await readFile(grafts, 'utf8'), entry);
  assert.equal(await snapshot(repo), before);
}

export async function diverge(repo: string, trunk: Readonly<Record<string, string>>): Promise<string> {
  git(repo, 'checkout', '-q', 'main');
  return commit(repo, trunk);
}

function writeLooseGitObjectSync(repo: string, kind: 'blob' | 'tree' | 'commit' | 'tag', body: Buffer): string {
  const payload = Buffer.concat([Buffer.from(`${kind} ${body.length}\0`, 'latin1'), body]);
  const sha = createHash('sha1').update(payload).digest('hex');
  const dir = join(repo, '.git', 'objects', sha.slice(0, 2));
  const dest = join(dir, sha.slice(2));
  if (!statSync(dest, { throwIfNoEntry: false })?.isFile()) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(dest, deflateSync(payload));
  }
  return sha;
}

export function writeLooseCommitSync(
  repo: string,
  options: { readonly tree: string; readonly parents: readonly string[]; readonly message: string },
): string {
  const lines = [
    `tree ${options.tree}`,
    ...options.parents.map((p) => `parent ${p}`),
    'author t <t@example.invalid> 1700000000 +0000',
    'committer t <t@example.invalid> 1700000000 +0000',
    '',
    `${options.message}\n`,
  ];
  return writeLooseGitObjectSync(repo, 'commit', Buffer.from(lines.join('\n'), 'utf8'));
}

export function writeLooseAnnotatedTagSync(repo: string, tagName: string, targetCommitSha: string, message: string): string {
  const lines = [
    `object ${targetCommitSha}`,
    'type commit',
    `tag ${tagName}`,
    'tagger t <t@example.invalid> 1700000000 +0000',
    '',
    `${message}\n`,
  ];
  const tagSha = writeLooseGitObjectSync(repo, 'tag', Buffer.from(lines.join('\n'), 'utf8'));
  const tagRef = join(repo, '.git', 'refs', 'tags', tagName);
  mkdirSync(dirname(tagRef), { recursive: true });
  writeFileSync(tagRef, `${tagSha}\n`);
  return tagSha;
}

export function commitOrphanLooseSync(repo: string, branchName: string, files: Readonly<Record<string, string>>): string {
  for (const name of readdirSync(repo)) {
    if (name !== '.git') rmSync(join(repo, name), { recursive: true, force: true });
  }
  rmSync(join(repo, '.git', 'index'), { force: true });
  writeFileSync(join(repo, '.git', 'HEAD'), `ref: refs/heads/${branchName}\n`);
  const treeEntries: Buffer[] = [];
  for (const [name, content] of Object.entries(files).sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)))) {
    mkdirSync(dirname(join(repo, name)), { recursive: true });
    writeFileSync(join(repo, name), content);
    const blobSha = writeLooseGitObjectSync(repo, 'blob', Buffer.from(content, 'utf8'));
    treeEntries.push(Buffer.concat([Buffer.from(`100644 ${name}\0`, 'utf8'), Buffer.from(blobSha, 'hex')]));
  }
  const treeSha = writeLooseGitObjectSync(repo, 'tree', Buffer.concat(treeEntries));
  const commitSha = writeLooseCommitSync(repo, { tree: treeSha, parents: [], message: 'c' });
  const branchRef = join(repo, '.git', 'refs', 'heads', branchName);
  mkdirSync(dirname(branchRef), { recursive: true });
  writeFileSync(branchRef, `${commitSha}\n`);
  git(repo, 'reset', '--hard', commitSha);
  return commitSha;
}

export function mergeFlatTopicLooseSync(
  repo: string,
  firstParentSha: string,
  secondParentSha: string,
  extraFiles: Readonly<Record<string, string>>,
): string {
  for (const [name, content] of Object.entries(extraFiles)) {
    writeFileSync(join(repo, name), content);
  }
  const names = readdirSync(repo).filter((name) => name !== '.git').sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const treeEntries = names.map((name) => {
    const blobSha = writeLooseGitObjectSync(repo, 'blob', readFileSync(join(repo, name)));
    return Buffer.concat([Buffer.from(`100644 ${name}\0`, 'utf8'), Buffer.from(blobSha, 'hex')]);
  });
  const treeSha = writeLooseGitObjectSync(repo, 'tree', Buffer.concat(treeEntries));
  const mergeSha = writeLooseCommitSync(repo, { tree: treeSha, parents: [firstParentSha, secondParentSha], message: 'merge' });
  writeFileSync(join(repo, '.git', 'refs', 'heads', 'main'), `${mergeSha}\n`);
  git(repo, 'reset', '--hard', mergeSha);
  return mergeSha;
}

export function commitNames(repo: string, parent: string, names: readonly Buffer[]): string {
  const blob = git(repo, 'rev-parse', `${parent}:a.txt`);
  const rawEntries = [Buffer.from('a.txt'), ...names]
    .sort((a, b) => Buffer.compare(a, b))
    .map((name) => Buffer.concat([Buffer.from('100644 ', 'latin1'), name, Buffer.from([0]), Buffer.from(blob, 'hex')]));
  const tree = writeLooseGitObjectSync(repo, 'tree', Buffer.concat(rawEntries));
  return writeLooseCommitSync(repo, { tree, parents: [parent], message: 'names' });
}

export function hooksConfig(hooks: string): string {
  return `[core]\n\thooksPath = ${hooks.replaceAll('\\', '/')}\n`;
}
