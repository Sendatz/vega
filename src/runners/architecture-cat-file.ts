import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { gitWorktreeRootSync, isSystemGitActive, tryReadLooseObjectsBatch } from '../core/git.js';

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export async function readArchitectureBatch(repoRoot: string, objects: readonly string[]): Promise<Buffer> {
  const ids: string[] = [];
  for (const object of objects) {
    if (typeof object !== 'string' || !OBJECT_ID.test(object)) {
      throw new Error(`Invalid git object ID: ${JSON.stringify(object)}`);
    }
    ids.push(object);
  }
  if (ids.length === 0) return Buffer.alloc(0);
  if (isSystemGitActive()) {
    if (statSync(repoRoot, { throwIfNoEntry: false }) === undefined) {
      const err = new Error('spawn git ENOENT') as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    }
    if (
      gitWorktreeRootSync(repoRoot) === ''
      && statSync(join(repoRoot, 'HEAD'), { throwIfNoEntry: false }) === undefined
      && statSync(join(repoRoot, 'objects'), { throwIfNoEntry: false }) === undefined
    ) {
      throw new Error('git cat-file failed: fatal: not a git repository (or any of the parent directories): .git\n');
    }
  }
  const fast = await tryReadLooseObjectsBatch(repoRoot, ids);
  if (fast !== undefined) return fast;
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['cat-file', '--batch'], { cwd: repoRoot, stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    const errors: Buffer[] = [];
    let streamError: Error | undefined;
    for (const stream of [child.stdin, child.stdout, child.stderr]) {
      stream.on('error', (error) => {
        streamError ??= error;
      });
    }
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => errors.push(chunk));
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code !== 0) reject(new Error(`git cat-file failed: ${Buffer.concat(errors).toString('utf8') || signal || `exit ${code}`}`));
      else if (streamError !== undefined) reject(streamError);
      else resolve(Buffer.concat(chunks));
    });
    child.stdin.end(`${ids.join('\n')}\n`);
  });
}
