import { execGit, tryDiffLooseRawEntries, tryResolveLooseCommit } from '../core/git.js';

export async function changedPathsWithPreviousNames(
  repoRoot: string, baseSha: string, headSha: string,
): Promise<readonly string[]> {
  const fastEntries = await tryDiffLooseRawEntries(repoRoot, baseSha, headSha);
  if (fastEntries !== undefined) {
    return [...new Set(fastEntries.map((entry) => entry.path))].sort();
  }
  const [resolvedBase, resolvedHead] = await Promise.all([
    tryResolveLooseCommit(repoRoot, baseSha),
    tryResolveLooseCommit(repoRoot, headSha),
  ]);
  if (resolvedBase === null || resolvedHead === null) {
    throw new Error('git diff failed: unknown revision');
  }
  const output = await execGit(repoRoot, [
    '-c', 'diff.autoRefreshIndex=false', 'diff', '--name-status', '-z', '-M', '--no-ext-diff', '--no-textconv',
    baseSha, headSha, '--',
  ]);
  const fields = output.split('\0');
  const paths = new Set<string>();
  let index = 0;
  while (index < fields.length) {
    const status = fields[index] ?? '';
    if (status === '') {
      index += 1;
      continue;
    }
    const width = status.startsWith('R') || status.startsWith('C') ? 2 : 1;
    for (const path of fields.slice(index + 1, index + 1 + width)) if (path !== '') paths.add(path);
    index += 1 + width;
  }
  return [...paths].sort();
}
