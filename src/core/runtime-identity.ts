import { constants, type Dirent, type Stats } from 'node:fs';
import { open, lstat, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { measureBuild, type BuildIdentity } from './build-identity.js';

export type RuntimeIdentityStatus = 'matches' | 'mismatch' | 'missing' | 'invalid' | 'unavailable';

export interface RuntimeIdentity {
  readonly entryRealpath: string | null;
  readonly status: RuntimeIdentityStatus;
  readonly build: BuildIdentity | null;
}

const digestPattern = /^[a-f0-9]{64}$/;
const shaPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const fields = ['schemaVersion', 'version', 'sourceSha', 'dirty', 'moduleCount', 'modulesSha256', 'buildId'] as const;

const result = (entryRealpath: string | null, status: RuntimeIdentityStatus, build: BuildIdentity | null = null): RuntimeIdentity => ({
  entryRealpath,
  status,
  build,
});

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const isBuildIdentity = (value: unknown): value is BuildIdentity => {
  if (!isRecord(value) || Object.keys(value).length !== fields.length || !fields.every((field) => Object.hasOwn(value, field))) return false;
  if (value.schemaVersion !== 1 || typeof value.version !== 'string' || value.version.trim().length === 0) return false;
  if (value.sourceSha !== null && (typeof value.sourceSha !== 'string' || !shaPattern.test(value.sourceSha) || /^0+$/.test(value.sourceSha))) return false;
  if (value.dirty !== null && typeof value.dirty !== 'boolean') return false;
  if ((value.sourceSha === null) !== (value.dirty === null)) return false;
  if (typeof value.moduleCount !== 'number' || !Number.isSafeInteger(value.moduleCount) || value.moduleCount < 1) return false;
  return typeof value.modulesSha256 === 'string' && digestPattern.test(value.modulesSha256)
    && typeof value.buildId === 'string' && digestPattern.test(value.buildId);
};

const sameBuild = (left: BuildIdentity, right: BuildIdentity): boolean => fields.every((field) => left[field] === right[field]);

const unavailableCode = (error: unknown): boolean => isRecord(error)
  && typeof error.code === 'string'
  && ['EACCES', 'EPERM', 'EIO', 'EMFILE', 'ENFILE', 'ENOTDIR'].includes(error.code);

const requireRegular = async (path: string): Promise<void> => {
  const metadata = await lstat(path);
  if (metadata.isSymbolicLink() || !metadata.isFile()) throw new TypeError();
};

const classifyEntry = async (entry: Dirent, fullPath: string): Promise<'dir' | 'file' | 'symlink' | 'other'> => {
  if (entry.isSymbolicLink()) return 'symlink';
  if (entry.isDirectory()) return 'dir';
  if (entry.isFile()) return 'file';
  if (entry.isSocket() || entry.isFIFO() || entry.isBlockDevice() || entry.isCharacterDevice()) return 'other';
  const metadata = await lstat(fullPath);
  if (metadata.isSymbolicLink()) return 'symlink';
  if (metadata.isDirectory()) return 'dir';
  if (metadata.isFile()) return 'file';
  return 'other';
};

const requireDirectoryEntriesWithoutSymlinks = async (dirPath: string): Promise<void> => {
  for (const entry of await readdir(dirPath, { withFileTypes: true })) {
    const childPath = join(dirPath, entry.name);
    const kind = await classifyEntry(entry, childPath);
    if (kind === 'symlink') throw new TypeError();
    if (kind === 'dir') await requireDirectoryEntriesWithoutSymlinks(childPath);
  }
};

const requireTreeWithoutSymlinks = async (path: string): Promise<void> => {
  const metadata = await lstat(path);
  if (metadata.isSymbolicLink()) throw new TypeError();
  if (!metadata.isDirectory()) return;
  await requireDirectoryEntriesWithoutSymlinks(path);
};

const sameFileVersion = (left: Stats, right: Stats): boolean =>
  left.dev === right.dev && left.ino === right.ino && left.size === right.size
  && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;

export const inspectRuntimeIdentity = async (packageRoot: string, entryFile: string): Promise<RuntimeIdentity> => {
  let root: string;
  try {
    root = await realpath(packageRoot);
  } catch {
    return result(null, 'unavailable');
  }

  let entryRealpath: string;
  try {
    entryRealpath = await realpath(entryFile);
  } catch {
    return result(null, 'invalid');
  }

  const binEntry = join(root, 'bin', 'svega');
  const cliEntry = join(root, 'dist', 'cli.js');
  if (entryRealpath !== binEntry && entryRealpath !== cliEntry) return result(entryRealpath, 'invalid');

  let manifestHandle: Awaited<ReturnType<typeof open>> | undefined;
  let openingManifest = false;
  try {
    const binDirectory = await lstat(join(root, 'bin'));
    const distDirectory = await lstat(join(root, 'dist'));
    if (binDirectory.isSymbolicLink() || !binDirectory.isDirectory() || distDirectory.isSymbolicLink() || !distDirectory.isDirectory()) {
      return result(entryRealpath, 'invalid');
    }
    await requireRegular(join(root, 'package.json'));
    await requireRegular(entryRealpath);
    await requireTreeWithoutSymlinks(join(root, 'bin'));
    await requireTreeWithoutSymlinks(join(root, 'dist'));
    const manifestPath = join(root, 'dist', 'build-identity.json');
    let manifestMetadata;
    try {
      manifestMetadata = await lstat(manifestPath);
    } catch (error) {
      return result(entryRealpath, isRecord(error) && error.code === 'ENOENT' ? 'missing' : 'unavailable');
    }
    if (manifestMetadata.isSymbolicLink() || !manifestMetadata.isFile()) return result(entryRealpath, 'invalid');
    if (manifestMetadata.size > 16 * 1024) return result(entryRealpath, 'invalid');
    openingManifest = true;
    manifestHandle = await open(manifestPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    openingManifest = false;
    const before = await manifestHandle.stat();
    if (!before.isFile() || before.size > 16 * 1024) return result(entryRealpath, 'invalid');
    const dataBuffer = Buffer.alloc(16 * 1024 + 1);
    let bytesRead = 0;
    while (bytesRead < dataBuffer.length) {
      const chunk = await manifestHandle.read(dataBuffer, bytesRead, dataBuffer.length - bytesRead, bytesRead);
      if (chunk.bytesRead === 0) break;
      bytesRead += chunk.bytesRead;
    }
    if (bytesRead > 16 * 1024) return result(entryRealpath, 'invalid');
    let parsed: unknown;
    try {
      parsed = JSON.parse(dataBuffer.subarray(0, bytesRead).toString('utf8'));
    } catch {
      return result(entryRealpath, 'invalid');
    }
    if (!isBuildIdentity(parsed)) return result(entryRealpath, 'invalid');
    const measured = await measureBuild(root, { sourceSha: parsed.sourceSha, dirty: parsed.dirty });
    const after = await manifestHandle.stat();
    if (!sameFileVersion(before, after)) return result(entryRealpath, 'unavailable');
    if (!sameBuild(parsed, measured)) return result(entryRealpath, 'mismatch');
    return result(entryRealpath, 'matches', measured);
  } catch (error) {
    if (error instanceof TypeError) return result(entryRealpath, 'invalid');
    if (openingManifest && isRecord(error) && error.code === 'ENOENT') return result(entryRealpath, 'missing');
    return result(entryRealpath, unavailableCode(error) ? 'unavailable' : 'invalid');
  } finally {
    await manifestHandle?.close().catch(() => undefined);
  }
};
