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

export interface PrWatchSnapshot {
  readonly entries: readonly PrWatchEntry[];
  readonly settled: readonly PrWatchTarget[];
}

export function planPrWatchRound(
  previous: PrWatchSnapshot,
  targets: readonly PrWatchTarget[] | undefined,
  reads: readonly (PrWatchRead & { readonly attempt: number })[],
  now: number,
  intervalMs: number,
  limit: number,
): { readonly snapshot: PrWatchSnapshot; readonly due: readonly PrWatchEntry[]; readonly nextCheckAt: number | null } {
  const validClock = Number.isSafeInteger(now) && now >= 0;
  const validInterval = Number.isSafeInteger(intervalMs) && intervalMs > 0;
  const validLimit = Number.isSafeInteger(limit) && limit >= 0;
  if (!validClock || !validInterval || !validLimit) throw new RangeError('Invalid watch round bounds');

  if (targets === undefined) return { snapshot: previous, due: [], nextCheckAt: null };

  const uniqueTargets: PrWatchTarget[] = [];
  const targetByKey = new Map<string, PrWatchTarget>();
  for (const target of targets) {
    const key = JSON.stringify([target.repo, target.pr]);
    const known = targetByKey.get(key);
    if (known !== undefined) {
      if (known.head !== target.head || known.mergeSha !== target.mergeSha) {
        throw new Error('Conflicting targets for one pull request');
      }
      continue;
    }
    targetByKey.set(key, target);
    uniqueTargets.push(target);
  }

  const settled: PrWatchTarget[] = [];
  const addSettled = (target: PrWatchTarget): void => {
    if (!settled.some((item) => sameTarget(item, target))) settled.push(targetOnly(target));
  };
  for (const receipt of previous.settled) addSettled(receipt);

  const activeTargets = uniqueTargets.filter((target) => !settled.some((receipt) => sameTarget(receipt, target)));
  let entries = rebuildPrWatch(previous.entries, activeTargets, now);
  const handled = new Set<string>();

  for (const read of reads) {
    const key = JSON.stringify([read.repo, read.pr, read.head, read.mergeSha]);
    if (handled.has(key)) continue;
    const wasPending = previous.entries.find((entry) => sameTarget(entry, read));
    const target = targetByKey.get(JSON.stringify([read.repo, read.pr]));
    if (wasPending === undefined || wasPending.attempt !== read.attempt || target === undefined || !sameTarget(target, read)) continue;
    if (read.result !== 'settled' && !Number.isSafeInteger(now + intervalMs)) {
      throw new RangeError('Watch retry time exceeds the safe integer range');
    }
    handled.add(key);
    entries = applyPrWatchRead(entries, read, now, intervalMs);
    if (read.result === 'settled') addSettled(read);
  }

  const due = duePrWatch(entries, now, limit);
  const nextCheckAt = entries.reduce<number | null>((next, entry) =>
    next === null || entry.nextCheckAt < next ? entry.nextCheckAt : next, null);
  return { snapshot: { entries, settled }, due, nextCheckAt };
}

function sameTarget(left: PrWatchTarget, right: PrWatchTarget): boolean {
  return left.repo === right.repo && left.pr === right.pr && left.head === right.head && left.mergeSha === right.mergeSha;
}

function targetOnly(target: PrWatchTarget): PrWatchTarget {
  return { repo: target.repo, pr: target.pr, head: target.head, mergeSha: target.mergeSha };
}
