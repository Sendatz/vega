import { isDeepStrictEqual } from 'node:util';
import { clearStaleActiveRun, isOpenWorkItem, reconcile } from './core/work.js';
import type { WorkEvent, WorkItem, WorkObservation, WorkStore } from './types.js';

export interface ObservedSnapshotResult {
  readonly store: WorkStore;
  readonly observations: Readonly<Record<string, WorkObservation>>;
  readonly changes: readonly { readonly id: string; readonly event: WorkEvent }[];
  readonly staleIds: ReadonlySet<string>;
}

export function reconcileObservedSnapshot(
  current: WorkStore,
  initial: readonly WorkItem[],
  input: Readonly<Record<string, WorkObservation>>,
  now: string,
): ObservedSnapshotResult {
  const initialById = new Map(initial.map((item) => [item.id, item]));
  const currentById = new Map(current.items.map((item) => [item.id, item]));
  const staleIds = new Set<string>();
  const observations: Record<string, WorkObservation> = {};
  const changes: { readonly id: string; readonly event: WorkEvent }[] = [];
  const accepted = new Map<string, WorkObservation>();
  const currentTimestamp = now > current.updatedAt ? now : current.updatedAt;

  for (const [id, original] of initialById) {
    const latest = currentById.get(id);
    if (latest === undefined || !isDeepStrictEqual(original, latest)) {
      staleIds.add(id);
      continue;
    }
    if (!isOpenWorkItem(latest)) continue;
    const observation = Object.hasOwn(input, id) ? input[id] : undefined;
    if (observation === undefined) {
      staleIds.add(id);
      continue;
    }
    observations[id] = observation;
    accepted.set(id, observation);
  }

  let changed = false;
  let updatedAt = currentTimestamp;
  const items = current.items.map((item) => {
    const observation = accepted.get(item.id);
    if (observation === undefined) return item;
    const itemNow = item.updatedAt > currentTimestamp ? item.updatedAt : currentTimestamp;
    const result = reconcile(clearStaleActiveRun(item), observation, itemNow);
    if (result.item !== item) {
      changed = true;
      if (itemNow > updatedAt) updatedAt = itemNow;
    }
    for (const event of result.changes) changes.push({ id: item.id, event });
    return result.item;
  });
  const store = changed
    ? { ...current, updatedAt, items }
    : current;

  return { store, observations, changes, staleIds };
}
