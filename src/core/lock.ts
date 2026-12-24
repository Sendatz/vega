import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface LockHandle {
  readonly path: string;
  readonly ownerFile: string;
}

const activeInProcessLocks = new Set<string>();
const inProcessLockEpochs = new Map<string, number>();
const inProcessLockWaiters = new Map<string, Set<() => void>>();
const inProcessContentionListeners = new Map<string, Set<() => void>>();

function bumpInProcessLockEpoch(path: string): void {
  inProcessLockEpochs.set(path, (inProcessLockEpochs.get(path) ?? 0) + 1);
}

export function readInProcessLockEpoch(lockDir: string, name: string): number {
  return inProcessLockEpochs.get(join(lockDir, `${name}.lock`)) ?? 0;
}

function notifyWaiters(map: Map<string, Set<() => void>>, path: string): void {
  const listeners = map.get(path);
  if (listeners === undefined) return;
  map.delete(path);
  for (const listener of listeners) listener();
}

export function waitForInProcessLockRelease(lockDir: string, name: string, epochBefore?: number): Promise<boolean> {
  const path = join(lockDir, `${name}.lock`);
  if (!activeInProcessLocks.has(path)) {
    const progressed = epochBefore !== undefined && (inProcessLockEpochs.get(path) ?? 0) !== epochBefore;
    return Promise.resolve(progressed);
  }
  return new Promise<boolean>((resolve) => {
    let waiters = inProcessLockWaiters.get(path);
    if (waiters === undefined) {
      waiters = new Set();
      inProcessLockWaiters.set(path, waiters);
    }
    waiters.add(() => resolve(true));
    notifyWaiters(inProcessContentionListeners, path);
  });
}

export function waitForInProcessLockContention(lockDir: string, name: string): Promise<void> {
  const path = join(lockDir, `${name}.lock`);
  if ((inProcessLockWaiters.get(path)?.size ?? 0) > 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let listeners = inProcessContentionListeners.get(path);
    if (listeners === undefined) {
      listeners = new Set();
      inProcessContentionListeners.set(path, listeners);
    }
    listeners.add(resolve);
  });
}

function hasCode(error: unknown, ...codes: string[]): boolean {
  return error instanceof Error && 'code' in error
    && typeof error.code === 'string' && codes.includes(error.code);
}

const TRANSIENT_CODES = ['EPERM', 'EACCES', 'EBUSY'];
const MAX_TRANSIENT_RETRIES = 16;

function retryTransient<T>(operation: () => T): T {
  for (let retries = 0; ; retries += 1) {
    try {
      return operation();
    } catch (error) {
      if (retries >= MAX_TRANSIENT_RETRIES || !hasCode(error, ...TRANSIENT_CODES)) throw error;
    }
  }
}

function readLockOwnerSync(path: string): (LockHandle & { readonly pid: number }) | undefined {
  try {
    const files = readdirSync(path);
    if (files.length === 0) return undefined;
    const [ownerFile] = files;
    const ownerPid = ownerFile === undefined ? undefined : /^([1-9]\d*)-[a-f0-9-]{36}\.pid$/.exec(ownerFile)?.[1];
    if (files.length !== 1 || ownerFile === undefined || ownerPid === undefined) {
      throw new Error(`Invalid lock owner in ${path}`);
    }
    return { path, ownerFile, pid: Number(ownerPid) };
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  }
}

function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (hasCode(error, 'ESRCH')) return false;
    if (hasCode(error, 'EPERM')) return true;
    throw error;
  }
}

export async function acquireLock(
  lockDir: string, name: string, { renameDir = renameSync }: { readonly renameDir?: (from: string, to: string) => void } = {},
): Promise<LockHandle> {
  if (!name || /[/\\\0]/.test(name)) throw new Error(`Invalid lock name: ${name}`);
  const path = join(lockDir, `${name}.lock`);
  const ownerFile = `${process.pid}-${randomUUID()}.pid`;
  let temporary: string;
  try {
    temporary = mkdtempSync(join(lockDir, '.svega-lock-'));
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
    mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    temporary = mkdtempSync(join(lockDir, '.svega-lock-'));
  }
  let moved = false;
  try {
    writeFileSync(join(temporary, ownerFile), '');
    let transientRetries = 0;
    const countRetry = (error: unknown): void => {
      if (transientRetries >= MAX_TRANSIENT_RETRIES || !hasCode(error, ...TRANSIENT_CODES)) throw error;
      transientRetries += 1;
    };
    for (;;) {
      try {
        renameDir(temporary, path);
        moved = true;
        activeInProcessLocks.add(path);
        bumpInProcessLockEpoch(path);
        return { path, ownerFile };
      } catch (error) {
        const contended = hasCode(error, 'EEXIST', 'ENOTEMPTY')
          || (hasCode(error, ...TRANSIENT_CODES)
            && retryTransient(() => statSync(path, { throwIfNoEntry: false }))?.isDirectory() === true);
        if (!contended) {
          countRetry(error);
          continue;
        }
      }
      const owner = retryTransient(() => readLockOwnerSync(path));
      if (owner === undefined) {
        try {
          rmdirSync(path);
        } catch (error) {
          if (!hasCode(error, 'ENOENT', 'ENOTEMPTY', 'EEXIST')) countRetry(error);
        }
        continue;
      }
      if (pidIsAlive(owner.pid)) throw new Error(`Lock ${name} is held by PID ${owner.pid}`);
      await releaseLock(owner);
    }
  } finally {
    if (!moved) rmSync(temporary, { recursive: true, force: true });
  }
}

export async function listStaleLocks(lockDir: string): Promise<string[]> {
  try {
    const stale: string[] = [];
    for (const entry of readdirSync(lockDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.endsWith('.lock')) continue;
      const path = join(lockDir, entry.name);
      const owner = retryTransient(() => readLockOwnerSync(path));
      if (owner === undefined || !pidIsAlive(owner.pid)) stale.push(path);
    }
    return stale.sort();
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return [];
    throw error;
  }
}

export async function releaseLock(
  { path, ownerFile }: LockHandle,
  { platform = process.platform, removeDir = rmdirSync }: { readonly platform?: NodeJS.Platform; readonly removeDir?: (path: string) => void } = {},
): Promise<void> {
  try {
    retryTransient(() => unlinkSync(join(path, ownerFile)));
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
  }
  try {
    retryTransient(() => removeDir(path));
  } catch (error) {
    const reclaimable = platform === 'win32' ? TRANSIENT_CODES : ['EBUSY'];
    if (!hasCode(error, 'ENOENT', 'ENOTEMPTY', 'EEXIST', ...reclaimable)) throw error;
  } finally {
    activeInProcessLocks.delete(path);
    bumpInProcessLockEpoch(path);
    notifyWaiters(inProcessLockWaiters, path);
  }
}
