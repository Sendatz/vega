import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { execGit, resolveRepositoryObjectsDirs, tryResolveLooseCommit } from './git.js';

const fullCommitId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const treeRecord = /^([0-7]{6}) (?:blob|tree|commit) ([0-9a-f]{40}|[0-9a-f]{64})\t([\s\S]+)$/;
const regularModes: ReadonlySet<string> = new Set(['100644', '100755']);
const undecodable = '�';

function readObjects(root: string, args: readonly string[]): Promise<string> {
  return execGit(root, ['--no-replace-objects', ...args]);
}

async function requireCommit(root: string, sha: string): Promise<void> {
  if (!fullCommitId.test(sha)) throw new Error(`Invalid commit id "${sha}"`);
  const fast = await tryResolveLooseCommit(root, sha, true);
  if (fast === sha) return;
  if (fast === null) throw new Error(`Not a full commit id "${sha}"`);
  const resolved = await readObjects(root, ['rev-parse', '--verify', '--end-of-options', `${sha}^{commit}`]);
  if (resolved.trim() !== sha) throw new Error(`Not a full commit id "${sha}"`);
}

function tryReadLooseObject(objectsDirs: readonly string[], oid: string): Buffer | undefined {
  if (oid.length !== 40 && oid.length !== 64) return undefined;
  for (const dir of objectsDirs) {
    const objPath = join(dir, oid.slice(0, 2), oid.slice(2));
    if (!statSync(objPath, { throwIfNoEntry: false })?.isFile()) continue;
    try {
      return inflateSync(readFileSync(objPath));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function isPacklessSingleObjectsDir(objectsDirs: readonly string[] | undefined): boolean {
  if (objectsDirs?.length !== 1 || objectsDirs[0] === undefined) return false;
  const packDir = join(objectsDirs[0], 'pack');
  try {
    if (statSync(packDir, { throwIfNoEntry: false })?.isDirectory()) {
      return !readdirSync(packDir).some((name) => name.endsWith('.pack'));
    }
    return true;
  } catch {
    return false;
  }
}

function tryWalkLooseTreeBlobs(
  objectsDirs: readonly string[] | undefined,
  commitSha: string,
  requested: ReadonlySet<string>,
): ReadonlyMap<string, string> | undefined {
  if (objectsDirs === undefined || (commitSha.length !== 40 && commitSha.length !== 64)) return undefined;
  if (requested.size === 0) return new Map<string, string>();
  const commitRaw = tryReadLooseObject(objectsDirs, commitSha);
  if (commitRaw === undefined) return undefined;
  const rootTreeOid = /^commit \d+\0tree ([0-9a-f]{40}|[0-9a-f]{64})\n/.exec(commitRaw.subarray(0, 128).toString('latin1'))?.[1];
  if (rootTreeOid === undefined || rootTreeOid.length !== commitSha.length) return undefined;
  const oidByteLen = commitSha.length === 64 ? 32 : 20;
  const neededDirs = new Set<string>();
  for (const req of requested) {
    let idx = req.indexOf('/');
    while (idx > 0) {
      neededDirs.add(req.slice(0, idx));
      idx = req.indexOf('/', idx + 1);
    }
  }
  const blobs = new Map<string, string>();
  let visitedTrees = 0;
  const walk = (treeOid: string, prefix: string): boolean => {
    visitedTrees += 1;
    if (visitedTrees > 128) return false;
    const raw = tryReadLooseObject(objectsDirs, treeOid);
    if (raw === undefined) return false;
    const nul = raw.indexOf(0);
    if (nul < 5 || raw.subarray(0, 5).toString('latin1') !== 'tree ') return false;
    let offset = nul + 1;
    while (offset < raw.length) {
      const sp = raw.indexOf(0x20, offset);
      if (sp < 0) return false;
      const entryNul = raw.indexOf(0x00, sp + 1);
      if (entryNul < 0 || entryNul + 1 + oidByteLen > raw.length) return false;
      const mode = raw.subarray(offset, sp).toString('latin1');
      const name = raw.subarray(sp + 1, entryNul).toString('utf8');
      const childOid = raw.subarray(entryNul + 1, entryNul + 1 + oidByteLen).toString('hex');
      offset = entryNul + 1 + oidByteLen;
      const fullPath = prefix === '' ? name : `${prefix}/${name}`;
      if (mode === '40000' || mode === '040000') {
        if (neededDirs.has(fullPath) && !walk(childOid, fullPath)) return false;
      } else if ((mode === '100644' || mode === '100755') && requested.has(fullPath)) {
        blobs.set(fullPath, childOid);
      }
    }
    return true;
  };
  return walk(rootTreeOid, '') ? blobs : undefined;
}

function tryReadLooseUtf8Blob(objectsDirs: readonly string[] | undefined, oid: string): string | undefined {
  if (objectsDirs === undefined) return undefined;
  const raw = tryReadLooseObject(objectsDirs, oid);
  if (raw === undefined) return undefined;
  const nul = raw.indexOf(0);
  if (nul < 5 || raw.subarray(0, 5).toString('latin1') !== 'blob ') return undefined;
  return raw.subarray(nul + 1).toString('utf8');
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
  const objectsDirs = await resolveRepositoryObjectsDirs(root, true);
  const fastBlobs = tryWalkLooseTreeBlobs(objectsDirs, baseSha, requested);
  const blobs = fastBlobs
    ?? regularBlobs(await readObjects(root, ['ls-tree', '-r', '-z', '--full-tree', baseSha]), requested);
  const packless = fastBlobs !== undefined && isPacklessSingleObjectsDir(objectsDirs);
  const sources = new Map<string, string>();
  for (const [path, object] of blobs) {
    const fastContent = tryReadLooseUtf8Blob(objectsDirs, object);
    if (fastContent === undefined && packless) {
      throw new Error(`Unable to read loose blob ${object} for ${JSON.stringify(path)}`);
    }
    const content = fastContent ?? await readObjects(root, ['cat-file', 'blob', object]);
    if (blobId(content, object.length) !== object) {
      throw new Error(`Blob for ${JSON.stringify(path)} is not exact UTF-8 text`);
    }
    sources.set(path, content);
  }
  return sources;
}
