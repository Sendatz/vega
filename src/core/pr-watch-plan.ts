export interface PrWatchTarget {
  readonly repo: string;
  readonly pr: number;
  readonly head: string;
  readonly mergeSha: string | null;
}

export interface PrWatchEntry extends PrWatchTarget {
  readonly attempt: number;
  readonly nextCheckAt: number;
  readonly reason: 'new' | 'changed' | 'waiting' | 'read-failed';
}

export function rebuildPrWatch(
  previous: readonly PrWatchEntry[],
  targets: readonly PrWatchTarget[],
  now: number,
): readonly PrWatchEntry[] {
  const result: PrWatchEntry[] = [];
  for (const target of targets) {
    const same = (item: PrWatchTarget): boolean => item.repo === target.repo && item.pr === target.pr;
    if (result.some(same)) continue;
    const old = previous.find(same);
    if (old !== undefined && old.head === target.head && old.mergeSha === target.mergeSha) {
      result.push(old);
    } else {
      result.push({ ...target, attempt: 0, nextCheckAt: now, reason: old === undefined ? 'new' : 'changed' });
    }
  }
  return result;
}
