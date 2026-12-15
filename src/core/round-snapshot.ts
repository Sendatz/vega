import type { NoticeState, DeliveredNotice } from './notice-state.js';
import type { PrWatchEntry, PrWatchRead, PrWatchSnapshot, PrWatchTarget } from './pr-watch-plan.js';
import type { StageCandidate, StageSlots, WorkStageSlot } from './stage-capacity.js';
import type { RoundInput, RoundLedger, RankedReady } from './work-round.js';

export interface RoundSnapshot {
  readonly schemaVersion: 1;
  readonly repo: string;
  readonly generation: number;
  readonly revision: number;
  readonly now: number;
  readonly intervalMs: number;
  readonly watchLimit: number;
  readonly work: RoundInput;
  readonly watch: {
    readonly previous: PrWatchSnapshot;
    readonly targets: readonly PrWatchTarget[] | null;
    readonly reads: readonly (PrWatchRead & { readonly attempt: number })[];
  };
  readonly notices: { readonly observed: readonly NoticeState[]; readonly delivered: readonly DeliveredNotice[] };
}

const stages: readonly WorkStageSlot[] = ['design', 'implement', 'full-check', 'review', 'land'];
const workStates: readonly RoundLedger['state'][] = ['running', 'waiting-pr', 'held', 'done'];
const watchReasons: readonly PrWatchEntry['reason'][] = ['new', 'changed', 'waiting', 'read-failed'];
const readResults: readonly PrWatchRead['result'][] = ['pending', 'settled', 'read-failed'];
const noticeReceipts: readonly DeliveredNotice['receipt'][] = ['acknowledged', 'unconfirmed'];

function invalid(path: string): never {
  throw new Error(`Invalid round snapshot field ${path}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function object(value: unknown, path: string, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (!isRecord(value)) return invalid(path);
  const keys = new Set([...required, ...optional]);
  for (const key of required) if (!Object.hasOwn(value, key)) invalid(`${path}.${key}`);
  for (const key of Object.keys(value)) if (!keys.has(key)) invalid(path);
  return value;
}

function text(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.trim() === '' || value.trim() !== value || /\p{Cc}/u.test(value)) return invalid(path);
  return value;
}

function integer(value: unknown, path: string, positive = false): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < (positive ? 1 : 0)) return invalid(path);
  return value;
}

function boolean(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') return invalid(path);
  return value;
}

function list<T>(value: unknown, path: string, parse: (item: unknown, itemPath: string) => T): T[] {
  if (!Array.isArray(value)) return invalid(path);
  return value.map((item: unknown, index: number) => parse(item, `${path}[${index}]`));
}

function optionalStrings(value: Record<string, unknown>, key: 'features' | 'resources', path: string): readonly string[] | undefined {
  if (!Object.hasOwn(value, key)) return undefined;
  return list(value[key], `${path}.${key}`, text);
}

function strings(value: unknown, path: string): readonly string[] {
  return list(value, path, text);
}

function paths(value: unknown, path: string, required = true): readonly string[] {
  const result = list(value, path, (item, itemPath) => {
    const itemText = text(item, itemPath);
    if (itemText.startsWith('/') || itemText.includes('\\') || itemText.split('/').some((part) => part === '' || part === '.' || part === '..' || /^[A-Za-z]:/u.test(part))) return invalid(itemPath);
    return itemText;
  });
  if (required && result.length === 0) return invalid(path);
  return result;
}

function stage(value: unknown, path: string): WorkStageSlot {
  const result = stages.find((item) => item === value);
  if (result === undefined) return invalid(path);
  return result;
}

function oneOf<T extends string>(value: unknown, choices: readonly T[], path: string): T {
  const result = choices.find((item) => item === value);
  if (result === undefined) return invalid(path);
  return result;
}

function sha(value: unknown, path: string): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{40}$/u.test(value)) return invalid(path);
  return value;
}

function nullableSha(value: unknown, path: string): string | null {
  return value === null ? null : sha(value, path);
}

function parseCapacity(value: unknown, path: string): StageSlots {
  const row = object(value, path, stages);
  return {
    design: integer(row.design, `${path}.design`),
    implement: integer(row.implement, `${path}.implement`),
    'full-check': integer(row['full-check'], `${path}.full-check`),
    review: integer(row.review, `${path}.review`),
    land: integer(row.land, `${path}.land`),
  };
}

function parseReady(value: unknown, path: string): RankedReady {
  const row = object(value, path, ['id', 'priority', 'queuedAt', 'dependsOn', 'ownedPaths', 'approved'], ['features', 'resources']);
  const features = optionalStrings(row, 'features', path);
  const resources = optionalStrings(row, 'resources', path);
  return {
    id: text(row.id, `${path}.id`), priority: integer(row.priority, `${path}.priority`), queuedAt: integer(row.queuedAt, `${path}.queuedAt`),
    dependsOn: strings(row.dependsOn, `${path}.dependsOn`), ownedPaths: paths(row.ownedPaths, `${path}.ownedPaths`), approved: boolean(row.approved, `${path}.approved`),
    ...(features === undefined ? {} : { features }), ...(resources === undefined ? {} : { resources }),
  };
}

function parseLedger(value: unknown, path: string): RoundLedger {
  const row = object(value, path, ['id', 'state', 'ownedPaths', 'stage'], ['features', 'resources']);
  const state = oneOf(row.state, workStates, `${path}.state`);
  const features = optionalStrings(row, 'features', path);
  const resources = optionalStrings(row, 'resources', path);
  return {
    id: text(row.id, `${path}.id`), state, ownedPaths: paths(row.ownedPaths, `${path}.ownedPaths`, state !== 'done'),
    stage: stage(row.stage, `${path}.stage`), ...(features === undefined ? {} : { features }), ...(resources === undefined ? {} : { resources }),
  };
}

function parseQueued(value: unknown, path: string): StageCandidate {
  const row = object(value, path, ['id', 'stage', 'priority', 'queuedAt']);
  return { id: text(row.id, `${path}.id`), stage: stage(row.stage, `${path}.stage`), priority: integer(row.priority, `${path}.priority`), queuedAt: integer(row.queuedAt, `${path}.queuedAt`) };
}

function uniqueIds(rows: readonly { readonly id: string }[], path: string): void {
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.id)) invalid(path);
    seen.add(row.id);
  }
}

function parseWork(value: unknown): RoundInput {
  const row = object(value, 'work', ['capacity', 'candidates', 'ledger', 'queued'], ['workerLimit']);
  const candidates = list(row.candidates, 'work.candidates', parseReady);
  const ledger = list(row.ledger, 'work.ledger', parseLedger);
  const queued = list(row.queued, 'work.queued', parseQueued);
  uniqueIds(candidates, 'work.candidates');
  uniqueIds(ledger, 'work.ledger');
  uniqueIds(queued, 'work.queued');
  const capacity = parseCapacity(row.capacity, 'work.capacity');
  const workerLimit = Object.hasOwn(row, 'workerLimit') ? integer(row.workerLimit, 'work.workerLimit') : undefined;
  return { capacity, candidates, ledger, queued, ...(workerLimit === undefined ? {} : { workerLimit }) };
}

function parseTarget(value: unknown, path: string): PrWatchTarget {
  const row = object(value, path, ['repo', 'pr', 'head', 'mergeSha']);
  return { repo: text(row.repo, `${path}.repo`), pr: integer(row.pr, `${path}.pr`, true), head: sha(row.head, `${path}.head`), mergeSha: nullableSha(row.mergeSha, `${path}.mergeSha`) };
}

function targetKey(target: PrWatchTarget): string {
  return JSON.stringify([target.repo, target.pr, target.head, target.mergeSha]);
}

function parseWatchEntry(value: unknown, path: string): PrWatchEntry {
  const row = object(value, path, ['repo', 'pr', 'head', 'mergeSha', 'attempt', 'nextCheckAt', 'reason']);
  const target = parseTarget({ repo: row.repo, pr: row.pr, head: row.head, mergeSha: row.mergeSha }, path);
  return { ...target, attempt: integer(row.attempt, `${path}.attempt`), nextCheckAt: integer(row.nextCheckAt, `${path}.nextCheckAt`), reason: oneOf(row.reason, watchReasons, `${path}.reason`) };
}

function parseWatch(value: unknown, repo: string, now: number, intervalMs: number): RoundSnapshot['watch'] {
  const row = object(value, 'watch', ['previous', 'targets', 'reads']);
  const previousRow = object(row.previous, 'watch.previous', ['entries', 'settled']);
  const entries = list(previousRow.entries, 'watch.previous.entries', parseWatchEntry);
  const settled = list(previousRow.settled, 'watch.previous.settled', parseTarget);
  const targets = row.targets === null ? null : list(row.targets, 'watch.targets', parseTarget);
  const reads = list(row.reads, 'watch.reads', (value, path) => {
    const read = object(value, path, ['repo', 'pr', 'head', 'mergeSha', 'result', 'attempt']);
    const target = parseTarget({ repo: read.repo, pr: read.pr, head: read.head, mergeSha: read.mergeSha }, path);
    const attempt = integer(read.attempt, `${path}.attempt`);
    const result = oneOf(read.result, readResults, `${path}.result`);
    if (result !== 'settled' && (attempt === Number.MAX_SAFE_INTEGER || !Number.isSafeInteger(now + intervalMs))) invalid(path);
    return { ...target, result, attempt };
  });
  for (const target of entries) if (target.repo !== repo) invalid('watch.previous.entries');
  for (const target of settled) if (target.repo !== repo) invalid('watch.previous.settled');
  for (const target of targets ?? []) if (target.repo !== repo) invalid('watch.targets');
  for (const target of reads) if (target.repo !== repo) invalid('watch.reads');
  const entryKeys = new Set<string>();
  for (const entry of entries) {
    const key = JSON.stringify([entry.repo, entry.pr]);
    if (entryKeys.has(key)) invalid('watch.previous.entries');
    entryKeys.add(key);
  }
  const settledKeys = new Set(settled.map(targetKey));
  if (entries.some((entry) => settledKeys.has(targetKey(entry)))) invalid('watch.previous');
  const observations = new Map<string, string>();
  for (const read of reads) {
    const key = JSON.stringify([read.repo, read.pr, read.head, read.mergeSha, read.attempt]);
    const existing = observations.get(key);
    if (existing !== undefined && existing !== read.result) invalid('watch.reads');
    observations.set(key, read.result);
  }
  return { previous: { entries, settled }, targets, reads };
}

function parseNotice(value: unknown, path: string): NoticeState {
  const row = object(value, path, ['target', 'sha', 'attempt', 'decision']);
  return { target: text(row.target, `${path}.target`), sha: sha(row.sha, `${path}.sha`), attempt: integer(row.attempt, `${path}.attempt`), decision: text(row.decision, `${path}.decision`) };
}

function parseNotices(value: unknown): RoundSnapshot['notices'] {
  const row = object(value, 'notices', ['observed', 'delivered']);
  const observed = list(row.observed, 'notices.observed', parseNotice);
  const delivered = list(row.delivered, 'notices.delivered', (item, path) => {
    const entry = object(item, path, ['target', 'sha', 'attempt', 'decision', 'receipt']);
    return { ...parseNotice({ target: entry.target, sha: entry.sha, attempt: entry.attempt, decision: entry.decision }, path), receipt: oneOf(entry.receipt, noticeReceipts, `${path}.receipt`) };
  });
  return { observed, delivered };
}

export function parseRoundSnapshot(value: unknown): RoundSnapshot {
  const row = object(value, 'snapshot', ['schemaVersion', 'repo', 'generation', 'revision', 'now', 'intervalMs', 'watchLimit', 'work', 'watch', 'notices']);
  if (row.schemaVersion !== 1) invalid('schemaVersion');
  const repo = text(row.repo, 'repo');
  const generation = integer(row.generation, 'generation', true);
  const revision = integer(row.revision, 'revision');
  const now = integer(row.now, 'now');
  const intervalMs = integer(row.intervalMs, 'intervalMs', true);
  const watchLimit = integer(row.watchLimit, 'watchLimit');
  if (!Number.isSafeInteger(now + intervalMs)) invalid('now');
  return { schemaVersion: 1, repo, generation, revision, now, intervalMs, watchLimit, work: parseWork(row.work), watch: parseWatch(row.watch, repo, now, intervalMs), notices: parseNotices(row.notices) };
}
