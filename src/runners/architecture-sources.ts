import { decodeArchitectureBatch } from './architecture-batch.js';
import { readArchitectureBatch } from './architecture-cat-file.js';
import { listArchitectureBlobs } from './architecture-tree.js';

export async function readArchitectureSources(repoRoot: string, commit: string): Promise<Map<string, string>> {
  const blobs = await listArchitectureBlobs(repoRoot, commit);
  const output = await readArchitectureBatch(repoRoot, blobs.map((blob) => blob.object));
  return decodeArchitectureBatch(blobs, output);
}
