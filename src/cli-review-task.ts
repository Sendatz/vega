import { verdictPrKey } from './core/verdict-ledger.js';
import { parseTaskId, resolveWorkItem } from './core/work.js';
import type { WorkItem, WorkStore } from './types.js';

function verdictPrRef(item: WorkItem): string | undefined {
  return item.stage === 'review-passed' || item.stage === 'merged' ? item.verdict.prRef : undefined;
}

function addMatch(matches: WorkItem[], item: WorkItem): void {
  if (!matches.includes(item)) matches.push(item);
}

export function resolveLinkedWorkItem(store: WorkStore, prRef: string): WorkItem | undefined {
  const key = verdictPrKey(prRef);
  const matches: WorkItem[] = [];
  for (const item of store.items) {
    const verdictRef = verdictPrRef(item);
    if ((item.pr !== undefined && verdictPrKey(String(item.pr)) === key)
      || (verdictRef !== undefined && verdictPrKey(verdictRef) === key)) {
      addMatch(matches, item);
    }
  }

  const workId = /^work:([\s\S]+)$/.exec(key)?.[1];
  if (workId !== undefined && parseTaskId(workId) !== undefined) {
    const resolved = resolveWorkItem(store, workId);
    if (resolved !== undefined) addMatch(matches, resolved);
  }
  if (matches.length > 1) {
    throw new Error(`Ambiguous linked work for PR ${prRef}: ${matches.map(({ id }) => id).join(', ')}`);
  }
  return matches[0];
}
