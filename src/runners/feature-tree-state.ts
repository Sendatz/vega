import { realpath } from 'node:fs/promises';
import { execGit, gitWorktreeRoot, tryIsWorktreeCleanAtCommit, tryIsWorktreeCleanAtHead, tryResolveLooseCommit } from '../core/git.js';

export async function worktreeState(repoRoot: string): Promise<string> {
  const top = await gitWorktreeRoot(repoRoot);
  const canonical = await realpath(repoRoot).catch(() => undefined);
  if (canonical !== undefined && top === canonical && await tryIsWorktreeCleanAtHead(repoRoot) === true) {
    return '';
  }
  return execGit(repoRoot, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all']);
}

export async function testedTreeChanged(tree: string, revision: string): Promise<boolean> {
  try {
    const top = await gitWorktreeRoot(tree);
    if (top.trim() !== tree) return true;
    const fastClean = await tryIsWorktreeCleanAtCommit(tree, revision);
    if (fastClean !== undefined) return !fastClean;
    const fastHead = await tryResolveLooseCommit(tree, 'HEAD');
    if (fastHead === null) return true;
    const head = typeof fastHead === 'string' ? fastHead : (await execGit(tree, ['rev-parse', 'HEAD'])).trim();
    if (head !== revision) return true;
    return (await worktreeState(tree)) !== '';
  } catch {
    return true;
  }
}
