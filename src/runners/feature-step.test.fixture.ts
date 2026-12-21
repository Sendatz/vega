import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';

export function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

export async function fixture(t: TestContext, source: string): Promise<{ dir: string; command: string }> {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const dir = await mkdtemp(join(cacheRoot, 'feature-step-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const script = join(dir, 'fixture.cjs');
  await writeFile(script, source);
  return { dir, command: `${quote(process.execPath)} ${quote(script)}` };
}

export function rejected(command: string, tail: string) {
  return {
    evidence: { command, exitCode: null, timedOut: false, stdoutSha256: sha256(''), stderrSha256: sha256('') },
    tail,
    signal: null,
    stoppedByRunner: false,
  };
}

export function throwingEnv(thrown: unknown, reads: { count: number }): NodeJS.ProcessEnv {
  return Object.freeze({
    get VALUE(): string {
      reads.count += 1;
      throw thrown;
    },
  });
}
