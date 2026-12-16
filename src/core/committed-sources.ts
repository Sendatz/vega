import { createHash } from 'node:crypto';
import { execGit } from './git.js';

const fullCommitId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const treeRecord = /^([0-7]{6}) (?:blob|tree|commit) ([0-9a-f]{40}|[0-9a-f]{64})\t([\s\S]+)$/;
const regularModes: ReadonlySet<string> = new Set(['100644', '100755']);
const undecodable = '�';

function readObjects(root: string, args: readonly string[]): Promise<string> {
  return execGit(root, ['--no-replace-objects', ...args]);
}

async function requireCommit(root: string, sha: string): Promise<void> {
  if (!fullCommitId.test(sha)) throw new Error(`Invalid commit id "${sha}"`);
  const resolved = await readObjects(root, ['rev-parse', '--verify', '--end-of-options', `${sha}^{commit}`]);
  if (resolved.trim() !== sha) throw new Error(`Not a full commit id "${sha}"`);
}

function regularBlobs(listing: string, requested: ReadonlySet<string>): ReadonlyMap<string, string> {
  const records = listing.split('\0');
  if (records.pop() !== '') throw new Error('Malformed ls-tree output: unterminated record');
  const blobs = new Map<string, string>();
  for (const record of records) {
    const [, mode, object, path] = treeRecord.exec(record) ?? [];
    if (mode === undefined || object === undefined || path === undefined) {
      throw new Error(`Malformed ls-tree record: ${JSON.stringify(record)}`);
    }
    if (regularModes.has(mode) && requested.has(path)) blobs.set(path, object);
  }
  return blobs;
}

function blobId(content: string, idLength: number): string {
  return createHash(idLength === 40 ? 'sha1' : 'sha256')
    .update(`blob ${Buffer.byteLength(content)}\0`)
    .update(content)
    .digest('hex');
}

export async function readCommittedSources(
  root: string,
  baseSha: string,
  files: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  const requested = new Set(files);
  for (const path of requested) {
    if (path.includes(undecodable)) throw new Error(`Ambiguous Git path ${JSON.stringify(path)}`);
  }
  await requireCommit(root, baseSha);
  const blobs = regularBlobs(await readObjects(root, ['ls-tree', '-r', '-z', '--full-tree', baseSha]), requested);
  const sources = new Map<string, string>();
  for (const [path, object] of blobs) {
    const content = await readObjects(root, ['cat-file', 'blob', object]);
    if (blobId(content, object.length) !== object) {
      throw new Error(`Blob for ${JSON.stringify(path)} is not exact UTF-8 text`);
    }
    sources.set(path, content);
  }
  return sources;
}
