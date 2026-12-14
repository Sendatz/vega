import { execGit } from '../core/git.js';

export async function worktreeState(repoRoot: string): Promise<string> {
  return execGit(repoRoot, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all']);
}

export async function testedTreeChanged(tree: string, revision: string): Promise<boolean> {
  try {
    const [top, head, status] = await Promise.all([
      execGit(tree, ['rev-parse', '--show-toplevel']), execGit(tree, ['rev-parse', 'HEAD']), worktreeState(tree),
    ]);
    return top.trim() !== tree || head.trim() !== revision || status !== '';
  } catch {
    return true;
  }
}
