import type { WorkItem, WorkEvent } from '../types.js';

export function reopenChecksPassedForGate(item: Extract<WorkItem, { readonly stage: 'checks-passed' }>, now: string): WorkItem {
  const { gate: _retired, ...withoutGate } = item;
  const event: WorkEvent = { at: now, from: 'checks-passed', to: 'in-progress', cause: 'gate', note: 'repeat gate started' };
  return {
    ...withoutGate,
    stage: 'in-progress',
    updatedAt: now,
    history: [...item.history, event],
  };
}
