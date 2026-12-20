import type { WorkItem, WorkRemoteObservation } from '../types.js';
import { discoveredPrIndexes, parseRemoteBatch } from './work-remote-batch.js';
import { readObservationGroup, readObservationRepo, type ObservationQueryOptions } from './work-remote-query.js';
import { defaultWorkExecutor, isImmediateWorkExecutor, readImmediateWorkExecResult, type WorkExecResult, type WorkExecutor } from './work.js';

const HOLD: WorkRemoteObservation = { available: false, reason: 'remote observation is incomplete or ambiguous' };
const MAX_GROUP_SIZE = 20;
const MAX_IN_FLIGHT = 2;
const MAX_CALL_TIMEOUT_MS = 5_000;

export interface ObserveRemoteGroupsOptions {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly deadlineMs: number;
  readonly now?: () => number;
  readonly executor?: WorkExecutor;
}

function duplicates<T>(items: readonly WorkItem[], value: (item: WorkItem) => T | undefined): Set<number> {
  const indexes = new Map<T, number[]>();
  items.forEach((item, index) => {
    const key = value(item);
    if (key === undefined) return;
    const matches = indexes.get(key) ?? [];
    matches.push(index);
    indexes.set(key, matches);
  });
  const result = new Set<number>();
  for (const matches of indexes.values()) {
    if (matches.length > 1) for (const index of matches) result.add(index);
  }
  return result;
}

function holdDuplicates(items: readonly WorkItem[]): Set<number> {
  const conflicts = new Set<number>();
  for (const index of duplicates(items, (item) => item.id)) conflicts.add(index);
  for (const index of duplicates(items, (item) => item.binding.branch)) conflicts.add(index);
  for (const index of duplicates(items, (item) => item.pr)) conflicts.add(index);
  return conflicts;
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) result.push(items.slice(index, index + size));
  return result;
}

function timedOutResult(): WorkExecResult {
  return {
    exitCode: null,
    signal: null,
    timedOut: true,
    stdout: Buffer.alloc(0),
    stderr: Buffer.alloc(0),
    durationMs: 0,
  };
}

function failedResult(): WorkExecResult {
  return { ...timedOutResult(), timedOut: false };
}

function createDeadlineExecutor(
  executor: WorkExecutor,
  deadlineMs: number,
  now: () => number | undefined,
): { readonly executor: WorkExecutor; readonly timedOut: () => boolean } {
  let timedOut = false;
  const deadlineExecutor: WorkExecutor = async (command, args, options) => {
    const startedAt = currentTime(now);
    if (startedAt === undefined || startedAt >= deadlineMs) {
      timedOut = true;
      return timedOutResult();
    }
    const timeoutMs = Math.min(MAX_CALL_TIMEOUT_MS, options.timeoutMs, deadlineMs - startedAt);
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      timedOut = true;
      return timedOutResult();
    }
    const callDeadline = startedAt + timeoutMs;
    if (isImmediateWorkExecutor(executor)) {
      try {
        const execPromise = executor(command, args, { ...options, timeoutMs });
        const immediate = readImmediateWorkExecResult(execPromise);
        let result: WorkExecResult;
        if (immediate !== undefined) {
          result = immediate;
        } else {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const timeout = new Promise<WorkExecResult>((resolve) => {
            timer = setTimeout(() => {
              timedOut = true;
              resolve(timedOutResult());
            }, timeoutMs);
          });
          try {
            result = await Promise.race([execPromise, timeout]);
          } finally {
            if (timer !== undefined) clearTimeout(timer);
          }
        }
        const time = currentTime(now);
        if (time === undefined || time >= callDeadline) {
          timedOut = true;
          return timedOutResult();
        }
        if (result.timedOut) timedOut = true;
        return result;
      } catch {
        return failedResult();
      }
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<WorkExecResult>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve(timedOutResult());
      }, timeoutMs);
    });
    try {
      const result = await Promise.race([
        executor(command, args, { ...options, timeoutMs }),
        timeout,
      ]);
      const time = currentTime(now);
      if (time === undefined || time >= callDeadline) {
        timedOut = true;
        return timedOutResult();
      }
      if (result.timedOut) timedOut = true;
      return result;
    } catch {
      return failedResult();
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  return { executor: deadlineExecutor, timedOut: () => timedOut };
}

function currentTime(now: () => number | undefined): number | undefined {
  try {
    const value = now();
    return Number.isFinite(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function monotonicClock(now: () => number): { readonly read: () => number | undefined; readonly invalid: () => boolean } {
  let previous = Number.NEGATIVE_INFINITY;
  let invalid = false;
  return {
    read: () => {
      if (invalid) return undefined;
      const value = currentTime(now);
      if (value === undefined || value < previous) {
        invalid = true;
        return undefined;
      }
      previous = value;
      return value;
    },
    invalid: () => invalid,
  };
}

export async function observeRemoteGroups(
  items: readonly WorkItem[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly deadlineMs: number; readonly now?: () => number; readonly executor?: WorkExecutor },
): Promise<readonly WorkRemoteObservation[]> {
  const observations = items.map(() => HOLD);
  if (items.length === 0 || !Number.isFinite(options.deadlineMs) || options.deadlineMs <= 0) return observations;
  const clock = monotonicClock(options.now ?? Date.now);
  const initialTime = clock.read();
  if (initialTime === undefined || initialTime >= options.deadlineMs) return observations;

  const conflicts = holdDuplicates(items);
  const reservations = new Map<number, number[]>();
  items.forEach((item, index) => {
    if (item.pr === undefined) return;
    const matches = reservations.get(item.pr) ?? [];
    matches.push(index);
    reservations.set(item.pr, matches);
  });
  const eligible = items.flatMap((item, index) => conflicts.has(index) || item.stage === 'merged' || item.stage === 'stopped'
    ? []
    : [{ item, index }]);
  if (eligible.length === 0) return observations;

  const timeoutMs = Math.min(MAX_CALL_TIMEOUT_MS, options.deadlineMs - initialTime);
  const executor = options.executor ?? defaultWorkExecutor;
  const repositoryDeadline = createDeadlineExecutor(executor, options.deadlineMs, clock.read);
  const queryOptions: ObservationQueryOptions = { cwd: options.cwd, env: options.env, timeoutMs, executor: repositoryDeadline.executor };
  const repository = await readObservationRepo(queryOptions);
  if (repository === undefined || repositoryDeadline.timedOut() || clock.invalid()) return observations;
  const groups = chunks(eligible, MAX_GROUP_SIZE);
  const discoveries = new Map<number, Set<number>>();
  let cursor = 0;
  const runGroup = async (group: typeof groups[number]): Promise<boolean> => {
    const time = clock.read();
    if (time === undefined || time >= options.deadlineMs) return true;
    const remaining = Math.min(MAX_CALL_TIMEOUT_MS, options.deadlineMs - time);
    const groupDeadline = createDeadlineExecutor(executor, options.deadlineMs, clock.read);
    const raw = await readObservationGroup(repository, group.map(({ item }) => item.binding.branch), {
      ...queryOptions,
      timeoutMs: remaining,
      executor: groupDeadline.executor,
    });
    if (groupDeadline.timedOut()) return true;
    const timeAfter = clock.read();
    if (timeAfter === undefined || timeAfter >= options.deadlineMs) return true;
    for (const [number, localIndexes] of discoveredPrIndexes(raw, group.map(({ item }) => item))) {
      const globalIndexes = discoveries.get(number) ?? new Set<number>();
      for (const localIndex of localIndexes) {
        const entry = group[localIndex];
        if (entry !== undefined) globalIndexes.add(entry.index);
      }
      discoveries.set(number, globalIndexes);
    }
    const parsed = parseRemoteBatch(raw, repository.nameWithOwner, group.map(({ item }) => item));
    parsed.forEach((observation, index) => {
      const entry = group[index];
      if (entry !== undefined) observations[entry.index] = observation;
    });
    return false;
  };

  const worker = async (): Promise<void> => {
    while (cursor < groups.length) {
      const time = clock.read();
      if (time === undefined || time >= options.deadlineMs) return;
      const group = groups[cursor];
      if (group === undefined) return;
      cursor += 1;
      if (await runGroup(group)) return;
    }
  };
  await Promise.all(Array.from({ length: Math.min(MAX_IN_FLIGHT, groups.length) }, () => worker()));

  for (const [number, indexes] of discoveries) {
    if (indexes.size > 1) for (const index of indexes) observations[index] = HOLD;
    for (const reservedIndex of reservations.get(number) ?? []) {
      for (const index of indexes) {
        if (reservedIndex !== index) {
          observations[index] = HOLD;
          observations[reservedIndex] = HOLD;
        }
      }
    }
  }
  return observations;
}
