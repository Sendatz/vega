import type { WorkItem, WorkStore } from '../types.js';
import { activeRunIsAlive, clearActiveRun, formatTaskDisplayId, isOpenWorkItem, type RunLiveness } from './work.js';

export interface GateAdmission {
  readonly blockingTasks: readonly string[];
  readonly items: readonly WorkItem[];
}

export function admitGate(
  store: WorkStore,
  claimantId: string,
  isAlive: RunLiveness = activeRunIsAlive,
): GateAdmission {
  const displayIds = new Set<string>();
  const items = store.items.map((item): WorkItem => {
    if (item.id === claimantId || !isOpenWorkItem(item) || item.activeRun?.kind !== 'gate') return item;
    if (!isAlive(item.activeRun.pid, item.activeRun.ownerEvidence)) return clearActiveRun(item);
    displayIds.add(formatTaskDisplayId(item.id));
    return item;
  });
  const blockingTasks = [...displayIds].sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
  return { blockingTasks, items: blockingTasks.length > 0 ? store.items : items };
}

export function blockingGateDisplayIds(store: WorkStore, claimantId: string, isAlive?: RunLiveness): readonly string[] {
  return admitGate(store, claimantId, isAlive).blockingTasks;
}
