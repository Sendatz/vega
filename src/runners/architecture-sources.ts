import { execGit, tryResolveLooseCommit } from '../core/git.js';
import { decodeArchitectureBatch } from './architecture-batch.js';
import { readArchitectureBatch } from './architecture-cat-file.js';
import { listArchitectureBlobs } from './architecture-tree.js';

const fullCommitId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

async function assertCommitId(repoRoot: string, commit: string): Promise<void> {
  const invalid = `Invalid commit id "${commit}"`;
  if (!fullCommitId.test(commit)) throw new Error(invalid);
  const fast = await tryResolveLooseCommit(repoRoot, commit);
  if (fast === commit) return;
  if (fast === null) throw new Error(invalid);
  const verified = await execGit(repoRoot, ['rev-parse', '--verify', '--end-of-options', `${commit}^{commit}`])
    .catch((cause: unknown) => { throw new Error(invalid, { cause }); });
  if (verified.trim() !== commit) throw new Error(invalid);
}

export async function readArchitectureSources(repoRoot: string, commit: string): Promise<Map<string, string>> {
  await assertCommitId(repoRoot, commit);
  const blobs = await listArchitectureBlobs(repoRoot, commit);
  const output = await readArchitectureBatch(repoRoot, blobs.map((blob) => blob.object));
  return decodeArchitectureBatch(blobs, output);
}
