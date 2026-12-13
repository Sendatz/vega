import { isArchitectureSourcePath } from '../core/architecture-paths.js';
import { execGit } from '../core/git.js';

const fullCommitId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const regularModes: ReadonlySet<string> = new Set(['100644', '100755']);

export interface ArchitectureBlob {
  readonly path: string;
  readonly object: string;
}

export async function listArchitectureBlobs(repoRoot: string, commit: string): Promise<ArchitectureBlob[]> {
  if (!fullCommitId.test(commit)) throw new Error(`Invalid commit id "${commit}"`);
  const listing = await execGit(repoRoot, ['ls-tree', '-r', '-z', '--full-tree', commit]);
  const blobs: ArchitectureBlob[] = [];
  for (const record of listing.split('\0')) {
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const [mode = '', , object] = record.slice(0, tab).split(' ');
    const path = record.slice(tab + 1);
    if (regularModes.has(mode) && object !== undefined && isArchitectureSourcePath(path)) blobs.push({ path, object });
  }
  return blobs;
}
