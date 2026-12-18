import { createHash } from 'node:crypto';
import { constants, copyFileSync, mkdirSync, readdirSync, readlinkSync, rmSync, symlinkSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { CachePaths, StackId } from '../types.js';

export function resolveCacheRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.SVEGA_CACHE_DIR || join(env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'svega');
}

export function resolveRepoStateDir(repoCommonDir: string, env?: NodeJS.ProcessEnv): string {
  const repoKey = createHash('sha256').update(resolve(repoCommonDir)).digest('hex').slice(0, 12);
  return join(resolveCacheRoot(env), 'repos', repoKey, 'evidence');
}

export async function ensureDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
}

export async function readJsonIfExists(path: string): Promise<unknown> {
  try {
    const data: unknown = JSON.parse(await readFile(path, 'utf8'));
    return data;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const json = JSON.stringify(value, null, 2);
  if (json === undefined) throw new TypeError('Value cannot be serialized as JSON');
  const parent = dirname(path);
  await ensureDir(parent);
  const temporary = await mkdtemp(join(parent, '.svega-json-'));
  const file = join(temporary, 'value.json');
  try {
    await writeFile(file, `${json}\n`, { mode: 0o600 });
    await rename(file, path);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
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

export function copyDirSync(sourceDir: string, destinationDir: string): void {
  mkdirSync(destinationDir, { recursive: true });
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    const srcPath = join(sourceDir, entry.name);
    const destPath = join(destinationDir, entry.name);
    if (entry.isDirectory()) {
      copyDirSync(srcPath, destPath);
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
      } catch {
        rmSync(destPath, { force: true });
        copyFileSync(srcPath, destPath, constants.COPYFILE_FICLONE);
      }
    }
  }
}
