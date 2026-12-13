import { execGit } from '../core/git.js';
import { decodeArchitectureBatch } from './architecture-batch.js';
import { readArchitectureBatch } from './architecture-cat-file.js';
import { listArchitectureBlobs } from './architecture-tree.js';

const fullCommitId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export async function readArchitectureSources(repoRoot: string, commit: string): Promise<Map<string, string>> {
  if (!fullCommitId.test(commit) || (await execGit(repoRoot, ['cat-file', '-t', commit])).trim() !== 'commit') {
    throw new Error(`Invalid commit id "${commit}"`);
  }
  const blobs = await listArchitectureBlobs(repoRoot, commit);
  const output = await readArchitectureBatch(repoRoot, blobs.map((blob) => blob.object));
  return decodeArchitectureBatch(blobs, output);
}
