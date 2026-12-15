import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { lstat } from 'node:fs/promises';
import { readJsonIfExists, writeJsonAtomic } from './cache.js';
import { advanceDispatch, initialDispatch, isDispatchState, type DispatchAction, type DispatchRequest, type DispatchState } from './dispatch-state.js';
import { acquireWorkLockWithRetry } from './work.js';
import { releaseLock } from './lock.js';

export interface UpdateDispatchOptions {
  readonly evidenceDir: string;
  readonly repo: string;
  readonly action: DispatchAction;
  readonly verifyTarget: (request: DispatchRequest) => Promise<void>;
  readonly lockTimeoutMs?: number;
  readonly clock?: () => number;
}

export function defaultDispatchPath(evidenceDir: string): string {
  return join(evidenceDir, 'dispatch.json');
}

export async function loadDispatch(evidenceDir: string, repo: string): Promise<DispatchState | undefined> {
  const path = defaultDispatchPath(evidenceDir);
  try {
    const entry = await lstat(path);
    if (!entry.isFile()) throw new Error('Invalid dispatch state');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    if (error instanceof Error && error.message === 'Invalid dispatch state') throw error;
    throw new Error('Invalid dispatch state');
  }
  let value: unknown;
  try {
    value = await readJsonIfExists(path);
  } catch {
    throw new Error('Invalid dispatch state');
  }
  if (value === undefined) throw new Error('Invalid dispatch state');
  if (!isDispatchState(value) || value.repo !== repo) throw new Error('Invalid dispatch state');
  return value;
}

export async function updateDispatch(options: UpdateDispatchOptions): Promise<{ readonly state: DispatchState; readonly changed: boolean }> {
  const lock = await acquireWorkLockWithRetry(options.evidenceDir, 'work', options.lockTimeoutMs ?? 5000);
  try {
    const currentState = await loadDispatch(options.evidenceDir, options.repo);
    let current: DispatchState;
    if (currentState === undefined) {
      if (options.action.kind !== 'reserve' || options.action.generation !== 1 || options.action.repo !== options.repo) {
        throw new Error('Invalid dispatch transition');
      }
      current = initialDispatch(options.repo, options.action.owner);
    } else {
      current = currentState;
    }

    const samplesClock = options.action.kind === 'reserve' || options.action.kind === 'issue' || options.action.kind === 'expire';
    const now = samplesClock ? options.clock?.() ?? Date.now() : undefined;
    if (now !== undefined && (!Number.isSafeInteger(now) || now < 0)) throw new Error('Invalid dispatch clock');
    const action = samplesClock && now !== undefined ? { ...options.action, now } : options.action;
    const next = advanceDispatch(current, action);
    if (isDeepStrictEqual(current, next)) return { state: current, changed: false };

    if (action.kind === 'reserve' || action.kind === 'issue') {
      const requestId = action.requestId;
      const request = next.requests.find((candidate) => candidate.requestId === requestId);
      if (request === undefined) throw new Error('Invalid dispatch transition');
      await options.verifyTarget(request);
      const commitTime = options.clock?.() ?? Date.now();
      if (!Number.isSafeInteger(commitTime) || commitTime < 0 || request.expiresAt <= commitTime) {
        throw new Error('Dispatch request expired before commit');
      }
    }

    await writeJsonAtomic(defaultDispatchPath(options.evidenceDir), next);
    return { state: next, changed: true };
  } finally {
    await releaseLock(lock);
  }
}
