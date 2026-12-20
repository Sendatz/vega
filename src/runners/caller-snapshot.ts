import { createHash } from 'node:crypto';
import { lstat, readFile, readlink } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { execGit, tryIsWorktreeCleanAtHead, tryResolveLooseCommit, tryResolveSymbolicRef } from '../core/git.js';
import { computeFileSha256 } from '../core/pack-sources.js';
import { decodeCallerRecords } from './caller-records.js';

async function inspectLeaf(repoRoot: string, path: string) {
  if (sep === '\\' && /[:\\]/.test(path)) throw new Error('Invalid Git status path');
  let parent = repoRoot;
  for (const part of path.split('/').slice(0, -1)) {
    parent = join(parent, part);
    if (!(await lstat(parent)).isDirectory()) throw new Error('Unsafe Git status path parent');
  }
  const file = join(repoRoot, path);
  return { file, stat: await lstat(file) };
}

async function snapshotEntry(repoRoot: string, path: string, record: string) {
  const fields = record.startsWith('? ') ? [] : record.split(' ', record.startsWith('u ') ? 7 : 6);
  if (fields[2]?.startsWith('S') || fields.includes('160000')) throw new Error('Unsupported Git submodule');
  const leaf = await inspectLeaf(repoRoot, path).catch((error: unknown) => {
    if (fields.at(-1) === '000000' && error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return undefined;
    }
    throw error;
  });
  if (leaf === undefined) return [record, 'absent'] as const;
  const { file, stat } = leaf;
  const executable = stat.mode & 0o111;
  if (stat.isFile()) return [record, 'file', executable, await computeFileSha256(file)] as const;
  if (stat.isSymbolicLink()) {
    const target = await readlink(file, { encoding: 'buffer' });
    return [record, 'symlink', executable, createHash('sha256').update(target).digest('hex')] as const;
  }
  throw new Error('Unsupported Git worktree entry');
}

export async function callerSnapshot(repoRoot: string): Promise<{ readonly clean: boolean; readonly fingerprint: string }> {
  if (!(await lstat(repoRoot)).isDirectory()) throw new Error('Invalid Git worktree root');
  const dotGitSt = await lstat(join(repoRoot, '.git')).catch(() => undefined);
  if (dotGitSt?.isFile()) {
    const raw = await readFile(join(repoRoot, '.git'), 'utf8').catch(() => '');
    if (raw.startsWith('gitdir: ')) {
      const target = resolve(repoRoot, raw.slice('gitdir: '.length).replace(/\r?\n$/, ''));
      if (!(await lstat(target).catch(() => undefined))?.isDirectory()) {
        throw new Error(`Invalid Git worktree metadata: ${target}`);
      }
    }
  }
  if (await tryIsWorktreeCleanAtHead(repoRoot) === true) {
    const [head, sym] = await Promise.all([
      tryResolveLooseCommit(repoRoot, 'HEAD'),
      tryResolveSymbolicRef(repoRoot, 'HEAD'),
    ]);
    if (typeof head === 'string' && (sym === null || (typeof sym === 'string' && sym.startsWith('refs/heads/')))) {
      const branch = sym === null ? '(detached)' : sym.slice('refs/heads/'.length);
      const validBranch = branch === '(detached)' || (
        !/[\x00-\x20\x7f\ufffd~^:?*\[\\]/.test(branch)
        && !branch.includes('..') && !branch.includes('@{') && !branch.endsWith('.')
        && !branch.split('/').some((part) => !part || part.startsWith('.') || part.endsWith('.lock'))
      );
      if (validBranch) {
        return {
          clean: true,
          fingerprint: createHash('sha256').update(JSON.stringify([head, branch])).digest('hex'),
        };
      }
    }
  }
  const { head, branch, entries } = decodeCallerRecords(await execGit(repoRoot, [
    '--no-optional-locks', 'status', '--porcelain=v2', '-z', '--branch', '--no-renames', '--untracked-files=all',
  ]));
  const hash = createHash('sha256').update(JSON.stringify([head, branch]));
  for (const { path, record } of entries) {
    hash.update(JSON.stringify(await snapshotEntry(repoRoot, path, record)));
  }
  return { clean: entries.length === 0, fingerprint: hash.digest('hex') };
}
