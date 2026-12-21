import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';

export const spellings = [
  '--trace-gc', '--trace-sync-io', '--enable-network-family-autoselection',
  '--interpreted-frames-native-stack', '--experimental-modules', '--no-network-family-autoselection',
].flatMap((flag) => [flag, '--' + flag.slice(2).replaceAll('-', '_')]);

const MAX_CONCURRENT = Math.min(4, Math.max(2, Math.floor(availableParallelism() / 2)));
let active = 0;
const waiters: (() => void)[] = [];

function acquire(): Promise<void> {
  if (active < MAX_CONCURRENT) {
    active += 1;
    return Promise.resolve();
  }
  return new Promise<void>((r) => {
    waiters.push(() => {
      active += 1;
      r();
    });
  });
}

function release(): void {
  active -= 1;
  const next = waiters.shift();
  if (next !== undefined) next();
}

export async function runAsync(cwd: string, args: readonly string[]) {
  await acquire();
  try {
    return await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [...args], { cwd, env: { TMPDIR: cwd }, stdio: ['ignore', 'pipe', 'pipe'] });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      child.stdout.on('data', (c: Buffer) => out.push(c));
      child.stderr.on('data', (c: Buffer) => err.push(c));
      child.on('error', reject);
      child.on('close', (status) => resolve({
        status, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'),
      }));
    });
  } finally {
    release();
  }
}
