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

export interface PrWatchRead extends PrWatchTarget {
  readonly result: 'pending' | 'settled' | 'read-failed';
}

export function applyPrWatchRead(
  entries: readonly PrWatchEntry[],
  read: PrWatchRead,
  now: number,
  intervalMs: number,
): readonly PrWatchEntry[] {
  const matches = (entry: PrWatchEntry): boolean =>
    entry.repo === read.repo && entry.pr === read.pr && entry.head === read.head && entry.mergeSha === read.mergeSha;
  const result: PrWatchEntry[] = [];
  for (const entry of entries) {
    if (!matches(entry)) {
      result.push(entry);
    } else if (read.result !== 'settled') {
      result.push({
        ...entry,
        attempt: entry.attempt + 1,
        nextCheckAt: now + intervalMs,
        reason: read.result === 'pending' ? 'waiting' : 'read-failed',
      });
    }
  }
  return result;
}

export function duePrWatch(entries: readonly PrWatchEntry[], now: number, limit: number): readonly PrWatchEntry[] {
  if (!(limit > 0)) return [];
  return entries
    .filter((entry) => entry.nextCheckAt <= now)
    .sort((a, b) => a.nextCheckAt - b.nextCheckAt)
    .slice(0, limit);
}
