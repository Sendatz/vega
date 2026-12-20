import { createHash } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

export interface BuildIdentity {
  readonly schemaVersion: 1;
  readonly version: string;
  readonly sourceSha: string | null;
  readonly dirty: boolean | null;
  readonly moduleCount: number;
  readonly modulesSha256: string;
  readonly buildId: string;
}

interface ModuleFile {
  readonly relativePath: string;
  readonly bytesSha256: string;
}

const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');

const readVersion = async (root: string): Promise<string> => {
  const packageJson: unknown = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  if (typeof packageJson !== 'object' || packageJson === null || !('version' in packageJson)) {
    throw new Error('package version is required');
  }
  const version = packageJson.version;
  if (typeof version !== 'string' || version.trim().length === 0) throw new Error('package version is required');
  return version.trim();
};

const validateSource = (source: { readonly sourceSha: string | null; readonly dirty: boolean | null }): void => {
  if (source.sourceSha === null && source.dirty === null) return;
  if (typeof source.sourceSha !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(source.sourceSha)) {
    throw new Error('source SHA must be a lowercase Git object ID');
  }
  if (typeof source.dirty !== 'boolean') throw new Error('dirty must be a boolean with a source SHA');
};

const requireRegularFile = async (path: string): Promise<void> => {
  const metadata = await lstat(path);
  if (metadata.isSymbolicLink() || !metadata.isFile()) throw new Error(`expected regular file: ${path}`);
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

const collectDistModules = async (root: string, directory = ''): Promise<ModuleFile[]> => {
  const absolute = join(root, 'dist', directory);
  const entries = await readdir(absolute, { withFileTypes: true });
  const nested = await Promise.all(entries.map(async (entry): Promise<ModuleFile[]> => {
    const name = entry.name;
    const relativePath = directory.length === 0 ? name : `${directory}/${name}`;
    const path = join(absolute, name);
    const kind = await classifyEntry(entry, path);
    if (kind === 'symlink') throw new Error(`symlinks are not allowed in dist: ${relativePath}`);
    if (kind === 'dir') {
      return collectDistModules(root, relativePath);
    }
    if (
      kind === 'file' &&
      /\.(?:js|mjs|cjs)$/.test(name) &&
      !relativePath.split('/').some((component) => /\.test\./i.test(component) || /\.map$/i.test(component))
    ) {
      return [{ relativePath: `dist/${relativePath}`, bytesSha256: sha256(await readFile(path)) }];
    }
    return [];
  }));
  return nested.flat();
};

export const measureBuild = async (
  root: string,
  source: { readonly sourceSha: string | null; readonly dirty: boolean | null },
): Promise<BuildIdentity> => {
  validateSource(source);
  const version = await readVersion(root);
  const binMetadata = await lstat(join(root, 'bin'));
  if (binMetadata.isSymbolicLink() || !binMetadata.isDirectory()) throw new Error('expected regular bin directory');
  await requireRegularFile(join(root, 'bin', 'svega'));
  const binSha = sha256(await readFile(join(root, 'bin', 'svega')));
  const distMetadata = await lstat(join(root, 'dist'));
  if (distMetadata.isSymbolicLink() || !distMetadata.isDirectory()) throw new Error('expected regular dist directory');
  const files = await collectDistModules(root);
  if (!files.some((file) => file.relativePath === 'dist/cli.js')) throw new Error('dist/cli.js is required');
  files.push({ relativePath: 'bin/svega', bytesSha256: binSha });
  files.sort((left, right) => left.relativePath < right.relativePath ? -1 : left.relativePath > right.relativePath ? 1 : 0);
  const pairs = files.map((file) => [file.relativePath, file.bytesSha256] as const);
  const modulesSha256 = sha256(JSON.stringify(pairs));
  const buildId = sha256(JSON.stringify([1, version, source.sourceSha, source.dirty, pairs.length, modulesSha256]));
  return { schemaVersion: 1, version, sourceSha: source.sourceSha, dirty: source.dirty, moduleCount: pairs.length, modulesSha256, buildId };
};
