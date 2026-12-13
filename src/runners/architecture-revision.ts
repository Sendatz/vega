import { execGit } from '../core/git.js';

const fullObjectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export async function resolveArchitectureCommit(repoRoot: string, rev: string): Promise<string> {
  if (rev === '' || rev.startsWith('-')) throw new Error(`Invalid git revision "${rev}"`);
  const commit = (await execGit(repoRoot, ['rev-parse', '--verify', '--end-of-options', `${rev}^{commit}`])).trim();
  if (!fullObjectId.test(commit)) throw new Error(`Git revision "${rev}" did not resolve to a full commit ID`);
  return commit;
}
