import type { WorkStore } from '../types.js';
import { activeRunIsAlive, formatTaskDisplayId, isOpenWorkItem, type RunLiveness } from './work.js';

export function blockingGateDisplayIds(
  store: WorkStore,
  claimantId: string,
  isAlive: RunLiveness = activeRunIsAlive,
): readonly string[] {
  const displayIds = new Set<string>();
  for (const item of store.items) {
    if (item.id === claimantId || !isOpenWorkItem(item) || item.activeRun?.kind !== 'gate') continue;
    if (!isAlive(item.activeRun.pid, item.activeRun.ownerEvidence)) continue;
    displayIds.add(formatTaskDisplayId(item.id));
  }
  return [...displayIds].sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
}
