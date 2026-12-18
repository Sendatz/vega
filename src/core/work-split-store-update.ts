import type { WorkItem, WorkSplitFields, WorkStore } from '../types.js';
import { splitWork } from './work-split.js';
import type { NewWork } from './work.js';
import { isWorkStore, updateWorkStore } from './work.js';

export interface SplitProgress {
  readonly parentId: string;
  readonly childIds: readonly string[];
  readonly pendingLeafIds: readonly string[];
  readonly complete: boolean;
}

export function splitProgress(store: WorkStore, parentId: string): SplitProgress {
  if (!isWorkStore(store)) throw new Error('Invalid work store.');
  const items = new Map(store.items.map((item) => [item.id, item]));
  const parent = items.get(parentId) as (WorkItem & WorkSplitFields) | undefined;
  if (parent?.splitInto === undefined) throw new Error(`Unknown split parent ${parentId}.`);

  const pendingLeafIds: string[] = [];
  const stack = [...parent.splitInto.childIds].reverse();
  while (stack.length > 0) {
    const id = stack.pop();
    if (id === undefined) continue;
    const item = items.get(id) as (WorkItem & WorkSplitFields) | undefined;
    if (item === undefined) throw new Error(`Invalid split family: missing child ${id}.`);
    if (item.splitInto !== undefined) {
      for (let index = item.splitInto.childIds.length - 1; index >= 0; index -= 1) {
        const childId = item.splitInto.childIds[index];
        if (childId !== undefined) stack.push(childId);
      }
    } else if (item.stage !== 'merged') {
      pendingLeafIds.push(item.id);
    }
  }

  return {
    parentId,
    childIds: parent.splitInto.childIds,
    pendingLeafIds,
    complete: pendingLeafIds.length === 0,
  };
}

export async function persistWorkSplit(
  storePath: string,
  parentId: string,
  headSha: string,
  children: readonly NewWork[],
  now: string,
): Promise<SplitProgress> {
  return updateWorkStore(storePath, (store) => {
    const timestamp = Date.parse(now) < Date.parse(store.updatedAt) ? store.updatedAt : now;
    const result = splitWork(store, parentId, headSha, children, timestamp);
    return { store: result.store, result: splitProgress(result.store, parentId) };
  });
}
