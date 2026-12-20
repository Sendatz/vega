import { execGit, tryResolveLooseCommit } from '../core/git.js';

const fullObjectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export async function resolveArchitectureCommit(repoRoot: string, rev: string): Promise<string> {
  if (rev === '' || rev.startsWith('-')) throw new Error(`Invalid git revision "${rev}"`);
  const fast = await tryResolveLooseCommit(repoRoot, rev);
  if (typeof fast === 'string') return fast;
  if (fast === null) throw new Error(`git rev-parse --verify failed for "${rev}"`);
  const verify = async (spec: string): Promise<string> => {
    const id = (await execGit(repoRoot, ['rev-parse', '--verify', '--end-of-options', spec])).trim();
    if (!fullObjectId.test(id)) throw new Error(`Git revision "${rev}" did not resolve to a full object ID`);
    return id;
  };
  // A suffix appended to `rev` would become part of a tree path, so peel only the verified ID.
  return verify(`${await verify(rev)}^{commit}`);
}
