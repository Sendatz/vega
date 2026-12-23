import { createHash, randomUUID } from 'node:crypto';
import { constants, copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import type { CachePaths, StackId } from '../types.js';

export function resolveCacheRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.SVEGA_CACHE_DIR || join(env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'svega');
}

export function resolveRepoStateDir(repoCommonDir: string, env?: NodeJS.ProcessEnv): string {
  const repoKey = createHash('sha256').update(resolve(repoCommonDir)).digest('hex').slice(0, 12);
  return join(resolveCacheRoot(env), 'repos', repoKey, 'evidence');
}

export async function ensureDir(path: string): Promise<void> {
  mkdirSync(path, { recursive: true, mode: 0o700 });
}

export async function prospectivePath(path: string, canonicalize: (path: string) => string = realpathSync): Promise<string> {
  const target = resolve(path);
  let cur = target;
  for (;;) {
    try {
      const resolved = canonicalize(cur);
      if (cur === target) return resolved;
      return resolve(resolved, relative(cur, target));
    } catch (err) {
      const code = typeof err === 'object' && err !== null && 'code' in err ? (err as { code?: unknown }).code : undefined;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') break;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  try {
    return await realpath(path);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    return resolve(await prospectivePath(dirname(path), canonicalize), relative(dirname(path), path));
  }
}

export function isDefinitelyMissingPath(targetPath: string): boolean {
  try {
    lstatSync(targetPath);
    return false;
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'ENOENT';
  }
}

export async function readJsonIfExists(path: string): Promise<unknown> {
  try {
    const data: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return data;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

let atomicWriteCounter = 0;

export async function writeTextAtomic(path: string, contents: string, dirMode?: number): Promise<void> {
  const parent = dirname(path);
  const file = join(parent, `.svega-tmp-${process.pid}-${++atomicWriteCounter}-${randomUUID().slice(0, 8)}.tmp`);
  try {
    try {
      writeFileSync(file, contents, { mode: 0o600, flag: 'wx' });
    } catch (firstError) {
      if (!(firstError instanceof Error && 'code' in firstError && firstError.code === 'ENOENT')) {
        throw firstError;
      }
      mkdirSync(parent, dirMode === undefined ? { recursive: true } : { recursive: true, mode: dirMode });
      writeFileSync(file, contents, { mode: 0o600, flag: 'wx' });
    }
    renameSync(file, path);
  } catch (error) {
    try { unlinkSync(file); } catch {}
    throw error;
  }
}

export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const json = JSON.stringify(value, null, 2);
  if (json === undefined) throw new TypeError('Value cannot be serialized as JSON');
  await writeTextAtomic(path, `${json}\n`, 0o700);
}

export function resolveCachePaths(stack: StackId, worktreeId: string, env?: NodeJS.ProcessEnv): CachePaths {
  if (!worktreeId || worktreeId === '.' || worktreeId === '..' || /[/\\\0]/.test(worktreeId)) {
    throw new Error(`Invalid worktree ID: ${worktreeId}`);
  }
  const rootDir = resolveCacheRoot(env);
  const worktreeDir = join(rootDir, 'worktrees', stack, worktreeId);
  return {
    rootDir,
    worktreeDir,
    baselineDir: join(worktreeDir, 'baselines'),
    lockDir: join(worktreeDir, 'locks'),
    evidenceDir: join(worktreeDir, 'evidence'),
    packsDir: join(rootDir, 'packs'),
  };
}

export function copyDirSync(
  sourceDir: string,
  destinationDir: string,
  insideGitDir = /(?:^|[/\\])\.git(?:[/\\]|$)/.test(sourceDir),
): void {
  mkdirSync(destinationDir, { recursive: true });
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    if (insideGitDir && (entry.name.endsWith('.lock') || entry.name.startsWith('tmp_pack_') || entry.name.startsWith('tmp_obj_'))) continue;
    const srcPath = join(sourceDir, entry.name);
    const destPath = join(destinationDir, entry.name);
    if (entry.isDirectory()) {
      copyDirSync(srcPath, destPath, insideGitDir || entry.name === '.git');
    } else if (entry.isSymbolicLink()) {
      const target = readlinkSync(srcPath);
      try {
        symlinkSync(target, destPath);
      } catch {
        rmSync(destPath, { force: true });
        symlinkSync(target, destPath);
      }
    } else if (entry.isFile()) {
      try {
        copyFileSync(srcPath, destPath, constants.COPYFILE_FICLONE);
      } catch (err) {
        if (insideGitDir && err instanceof Error && 'code' in err && err.code === 'ENOENT') continue;
        rmSync(destPath, { force: true });
        try {
          copyFileSync(srcPath, destPath, constants.COPYFILE_FICLONE);
        } catch (retryErr) {
          if (insideGitDir && retryErr instanceof Error && 'code' in retryErr && retryErr.code === 'ENOENT') continue;
          throw retryErr;
        }
      }
    }
  }
}

interface CachedTemplateTree {
  readonly leafDirs: readonly string[];
  readonly files: readonly string[];
  readonly symlinks: readonly (readonly [string, string])[];
}

const cachedTemplateTrees = new Map<string, CachedTemplateTree>();

function indexTemplateTree(rootDir: string): CachedTemplateTree {
  const leafDirs: string[] = [];
  const files: string[] = [];
  const symlinks: (readonly [string, string])[] = [];
  const walk = (dir: string, relPrefix: string, insideGitDir: boolean): boolean => {
    let hasChildDir = false;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (insideGitDir && entry.name.endsWith('.lock')) continue;
      const rel = relPrefix === '' ? entry.name : join(relPrefix, entry.name);
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        hasChildDir = true;
        walk(full, rel, insideGitDir || entry.name === '.git');
      } else if (entry.isSymbolicLink()) {
        symlinks.push([rel, readlinkSync(full)]);
      } else if (entry.isFile()) {
        files.push(rel);
      }
    }
    if (!hasChildDir && relPrefix !== '') leafDirs.push(relPrefix);
    return hasChildDir;
  };
  walk(rootDir, '', /(?:^|[/\\])\.git(?:[/\\]|$)/.test(rootDir));
  return { leafDirs, files, symlinks };
}

export function copyTemplateDirSync(templateDir: string, destinationDir: string): void {
  let tree = cachedTemplateTrees.get(templateDir);
  if (tree === undefined) {
    tree = indexTemplateTree(templateDir);
    cachedTemplateTrees.set(templateDir, tree);
  }
  mkdirSync(destinationDir, { recursive: true });
  for (const relDir of tree.leafDirs) {
    mkdirSync(join(destinationDir, relDir), { recursive: true });
  }
  for (const relFile of tree.files) {
    const src = join(templateDir, relFile);
    const dst = join(destinationDir, relFile);
    try {
      copyFileSync(src, dst, constants.COPYFILE_FICLONE);
    } catch {
      rmSync(dst, { force: true });
      copyFileSync(src, dst, constants.COPYFILE_FICLONE);
    }
  }
  for (const [relLink, target] of tree.symlinks) {
    const dst = join(destinationDir, relLink);
    try {
      symlinkSync(target, dst);
    } catch {
      rmSync(dst, { force: true });
      symlinkSync(target, dst);
    }
  }
}
