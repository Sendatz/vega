import type { WorkItem, WorkObservation, WorkRemoteObservation } from '../types.js';
import { observeRemoteGroups } from './work-remote-pool.js';
import { type WorkExecutor } from './work.js';

const MAX_LOCAL_IN_FLIGHT = 4;
const STALE_MERGED: WorkRemoteObservation = {
  available: false,
  reason: 'merged pull request does not match local branch head',
};

export interface ObserveTaskPoolOptions {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly deadlineMs: number;
  readonly local: (item: WorkItem) => Promise<WorkObservation>;
  readonly executor?: WorkExecutor;
  readonly now?: () => number;
}

function localObservations(
  items: readonly WorkItem[],
  local: (item: WorkItem) => Promise<WorkObservation>,
): Promise<readonly WorkObservation[]> {
  const observations: WorkObservation[] = new Array(items.length);
  let cursor = 0;
  let failed = false;
  let failure: unknown;

  const worker = async (): Promise<void> => {
    while (!failed) {
      const index = cursor;
      cursor += 1;
      const item = items[index];
      if (item === undefined) return;
      try {
        observations[index] = await local(item);
      } catch (error) {
        if (!failed) failure = error;
        failed = true;
        return;
      }
    }
  };

  return Promise.all(Array.from({ length: Math.min(MAX_LOCAL_IN_FLIGHT, items.length) }, () => worker()))
    .then(() => {
      if (failed) throw failure;
      return observations;
    });
}

function mergeObservation(local: WorkObservation, remote: WorkRemoteObservation): WorkObservation {
  const staleMerged = remote.available && remote.pr?.state === 'merged' &&
    local.branchHeadSha !== undefined && local.branchHeadSha !== remote.pr.headSha;
  const resolvedRemote = staleMerged ? STALE_MERGED : remote;
  if (resolvedRemote.available) return { ...local, remote: resolvedRemote };
  const { headIsAncestorOfTrunk, ...localFields } = local;
  void headIsAncestorOfTrunk;
  return { ...localFields, remote: resolvedRemote };
}

export async function observeTaskPool(
  items: readonly WorkItem[],
  options: ObserveTaskPoolOptions,
): Promise<Readonly<Record<string, WorkObservation>>> {
  if (items.length === 0) return {};
  const ids = new Set<string>();
  for (const item of items) {
    if (ids.has(item.id)) throw new Error(`duplicate work item ID: ${item.id}`);
    ids.add(item.id);
  }

  const remotePromise = observeRemoteGroups(items, {
    cwd: options.cwd,
    env: options.env,
    deadlineMs: options.deadlineMs,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.executor === undefined ? {} : { executor: options.executor }),
  });
  const localPromise = localObservations(items, options.local);
  const [remoteResult, localResult] = await Promise.allSettled([remotePromise, localPromise]);
  if (localResult.status === 'rejected') throw localResult.reason;
  if (remoteResult.status === 'rejected') throw remoteResult.reason;

  return Object.fromEntries(items.map((item, index) => {
    const local = localResult.value[index];
    const remote = remoteResult.value[index];
    if (local === undefined || remote === undefined) throw new Error('observation pool result did not match input');
    return [item.id, mergeObservation(local, remote)];
  }));
}
