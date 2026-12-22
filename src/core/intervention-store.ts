import { join } from 'node:path';
import { readJsonIfExists, writeJsonAtomic } from './cache.js';
import { releaseLock } from './lock.js';
import { acquireWorkLockWithRetry } from './work.js';

const OUTCOMES = ['resolved', 'handed-back', 'stopped'] as const;

export type InterventionOutcome = typeof OUTCOMES[number];

export interface Intervention {
  readonly id: string;
  readonly taskId: string;
  readonly operator: string;
  readonly startedAt: string;
  readonly endedAt?: string;
  readonly durationMs?: number;
  readonly reason?: string;
  readonly causeId?: string;
  readonly outcome?: InterventionOutcome;
}

export interface Regression {
  readonly id: string;
  readonly taskId: string;
  readonly prNumber?: number;
  readonly mergedAt: string;
  readonly detectedAt: string;
  readonly reportedBy: string;
  readonly causeId?: string;
  readonly fixPrNumber?: number;
  readonly revertSha?: string;
  readonly summary?: string;
}

export interface Change<T> {
  readonly items: readonly T[];
  readonly item: T;
}

export interface RecordFile<T> {
  readonly path: (evidenceDir: string) => string;
  readonly isItem: (value: unknown) => value is T;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseText(value: string, name: string): string {
  const text = value.trim();
  if (text === '' || text.length > 500 || /\p{Cc}/u.test(text)) {
    throw new Error(`${name} must be 1 to 500 characters without control characters`);
  }
  return text;
}

function parseCauseId(value: string, name: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(value)) throw new Error(`${name} must be a stable ID of up to 128 characters`);
  return value;
}

function parseUtc(value: string, name: string): string {
  const time = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(value) ? Date.parse(value) : Number.NaN;
  const normalized = Number.isFinite(time) ? new Date(time).toISOString() : '';
  if (normalized.slice(0, 19) !== value.slice(0, 19)) throw new Error(`${name} must be an ISO-8601 UTC time such as 2026-01-31T10:00:00Z`);
  return normalized;
}

function parsePrNumber(value: string, name: string): number {
  const number = /^[1-9]\d*$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(number)) throw new Error(`${name} must be a positive integer`);
  return number;
}

function parseRevertSha(value: string, name: string): string {
  if (!/^[0-9a-f]{40}$/.test(value)) throw new Error(`${name} must be a 40-character lowercase commit SHA`);
  return value;
}

function parseOutcome(value: string, name: string): InterventionOutcome {
  const outcome = OUTCOMES.find((candidate) => candidate === value);
  if (outcome === undefined) throw new Error(`${name} must be one of ${OUTCOMES.join(', ')}`);
  return outcome;
}

function optional<K extends string, V>(key: K, value: string | undefined, parse: (value: string, name: string) => V, name: string): { readonly [key in K]?: V } {
  return (value === undefined ? {} : { [key]: parse(value, name) }) as { readonly [key in K]?: V };
}

function nextId(prefix: string, items: readonly { readonly id: string }[]): string {
  return `${prefix}-${1 + Math.max(0, ...items.map(({ id }) => Number(id.slice(prefix.length + 1))))}`;
}

export function startIntervention(items: readonly Intervention[], input: {
  readonly taskId: string;
  readonly operator: string;
  readonly at: string;
  readonly reason?: string | undefined;
  readonly causeId?: string | undefined;
}): Change<Intervention> {
  const item: Intervention = {
    id: nextId('int', items),
    taskId: input.taskId,
    operator: parseText(input.operator, '--by'),
    startedAt: parseUtc(input.at, '--at'),
    ...optional('reason', input.reason, parseText, '--reason'),
    ...optional('causeId', input.causeId, parseCauseId, '--cause'),
  };
  return { items: [...items, item], item };
}

export function endIntervention(items: readonly Intervention[], input: {
  readonly taskId: string;
  readonly at: string;
  readonly id?: string | undefined;
  readonly operator?: string | undefined;
  readonly outcome?: string | undefined;
  readonly reason?: string | undefined;
  readonly causeId?: string | undefined;
}): Change<Intervention> {
  const open = items.filter((entry) => entry.taskId === input.taskId && entry.endedAt === undefined);
  if (input.id === undefined && open.length > 1) {
    throw new Error(`${input.taskId} has several open interventions; pass --id (${open.map(({ id }) => id).join(', ')})`);
  }
  const current = open.find((entry) => input.id === undefined || entry.id === input.id);
  if (current === undefined) throw new Error(`No open intervention${input.id === undefined ? '' : ` ${input.id}`} on ${input.taskId}`);
  if (input.operator !== undefined && parseText(input.operator, '--by') !== current.operator) {
    throw new Error(`${current.id} was started by ${current.operator}; omit --by or pass the same operator`);
  }
  const endedAt = parseUtc(input.at, '--at');
  const durationMs = Date.parse(endedAt) - Date.parse(current.startedAt);
  if (durationMs < 0) throw new Error(`--at must not be earlier than the start ${current.startedAt}`);
  const item: Intervention = {
    ...current,
    endedAt,
    durationMs,
    outcome: parseOutcome(input.outcome ?? 'resolved', '--outcome'),
    ...optional('reason', input.reason, parseText, '--reason'),
    ...optional('causeId', input.causeId, parseCauseId, '--cause'),
  };
  return { items: items.map((entry) => entry === current ? item : entry), item };
}

export function addRegression(items: readonly Regression[], input: {
  readonly taskId: string;
  readonly reportedBy: string;
  readonly detectedAt: string;
  readonly landing: { readonly prNumber: number; readonly mergedAt: string };
  readonly taskPr?: number | undefined;
  readonly mergedAt?: string | undefined;
  readonly pr?: string | undefined;
  readonly causeId?: string | undefined;
  readonly fixPr?: string | undefined;
  readonly revertSha?: string | undefined;
  readonly summary?: string | undefined;
}): Change<Regression> {
  const mergedAt = new Date(input.landing.mergedAt).toISOString();
  if (input.mergedAt !== undefined && parseUtc(input.mergedAt, '--merged-at') !== mergedAt) {
    throw new Error(`--merged-at differs from the recorded merge time ${mergedAt}`);
  }
  const detectedAt = parseUtc(input.detectedAt, '--detected-at');
  if (Date.parse(detectedAt) < Date.parse(mergedAt)) throw new Error(`--detected-at must not be earlier than the merge ${mergedAt}`);
  const recordedPr = [input.landing.prNumber, input.taskPr].find((value) => value !== undefined && value > 0);
  const prNumber = input.pr === undefined ? recordedPr : parsePrNumber(input.pr, '--pr');
  const item: Regression = {
    id: nextId('reg', items),
    taskId: input.taskId,
    ...(prNumber === undefined ? {} : { prNumber }),
    mergedAt,
    detectedAt,
    reportedBy: parseText(input.reportedBy, '--by'),
    ...optional('causeId', input.causeId, parseCauseId, '--cause'),
    ...optional('fixPrNumber', input.fixPr, parsePrNumber, '--fix-pr'),
    ...optional('revertSha', input.revertSha, parseRevertSha, '--revert-sha'),
    ...optional('summary', input.summary, parseText, '--summary'),
  };
  return { items: [...items, item], item };
}

function parses(value: unknown, parse: (value: string, name: string) => unknown): boolean {
  if (typeof value !== 'string') return false;
  try {
    parse(value, 'value');
    return true;
  } catch {
    return false;
  }
}

function absentOr(value: unknown, parse: (value: string, name: string) => unknown): boolean {
  return value === undefined || parses(value, parse);
}

function isPrNumber(value: unknown): boolean {
  return value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value > 0);
}

function isIdentified(value: unknown, prefix: string): value is Record<string, unknown> {
  return isRecord(value) && typeof value.id === 'string' && new RegExp(`^${prefix}-[1-9]\\d*$`).test(value.id)
    && parses(value.taskId, parseText) && absentOr(value.causeId, parseCauseId);
}

function isIntervention(value: unknown): value is Intervention {
  if (!isIdentified(value, 'int') || !parses(value.operator, parseText) || !parses(value.startedAt, parseUtc)
    || !absentOr(value.reason, parseText)) return false;
  if (value.endedAt === undefined) return value.durationMs === undefined && value.outcome === undefined;
  return typeof value.endedAt === 'string' && parses(value.endedAt, parseUtc) && parses(value.outcome, parseOutcome)
    && typeof value.durationMs === 'number' && value.durationMs >= 0
    && value.durationMs === Date.parse(value.endedAt) - Date.parse(String(value.startedAt));
}

function isRegression(value: unknown): value is Regression {
  return isIdentified(value, 'reg') && parses(value.mergedAt, parseUtc) && parses(value.detectedAt, parseUtc)
    && Date.parse(String(value.detectedAt)) >= Date.parse(String(value.mergedAt))
    && parses(value.reportedBy, parseText) && isPrNumber(value.prNumber) && isPrNumber(value.fixPrNumber)
    && absentOr(value.revertSha, parseRevertSha) && absentOr(value.summary, parseText);
}

export function defaultInterventionStorePath(evidenceDir: string): string {
  return join(evidenceDir, 'interventions.json');
}

export function defaultRegressionStorePath(evidenceDir: string): string {
  return join(evidenceDir, 'regressions.json');
}

export const interventionFile: RecordFile<Intervention> = { path: defaultInterventionStorePath, isItem: isIntervention };
export const regressionFile: RecordFile<Regression> = { path: defaultRegressionStorePath, isItem: isRegression };

export function decodeRecords<T extends { readonly id: string }>(value: unknown, isItem: RecordFile<T>['isItem']): readonly T[] | undefined {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.items) || !value.items.every(isItem)) return undefined;
  return new Set(value.items.map(({ id }) => id)).size === value.items.length ? value.items : undefined;
}

export async function loadRecords<T extends { readonly id: string }>(
  evidenceDir: string,
  file: RecordFile<T>,
): Promise<{ readonly available: boolean; readonly items: readonly T[] }> {
  const path = file.path(evidenceDir);
  const value = await readJsonIfExists(path);
  if (value === undefined) return { available: false, items: [] };
  const items = decodeRecords(value, file.isItem);
  if (items === undefined) throw new Error(`Invalid record store: ${path}`);
  return { available: true, items };
}

export async function updateRecords<T extends { readonly id: string }>(
  evidenceDir: string,
  file: RecordFile<T>,
  change: (items: readonly T[]) => Change<T>,
): Promise<T> {
  const lock = await acquireWorkLockWithRetry(evidenceDir, 'work', 5000);
  try {
    const { items, item } = change((await loadRecords(evidenceDir, file)).items);
    await writeJsonAtomic(file.path(evidenceDir), { version: 1, items });
    return item;
  } finally {
    await releaseLock(lock);
  }
}
