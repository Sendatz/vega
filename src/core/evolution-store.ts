import { join } from 'node:path';
import { writeJsonAtomic } from './cache.js';
import { loadRecords, updateRecords, type Change, type RecordFile } from './intervention-store.js';
import { releaseLock } from './lock.js';
import { acquireWorkLockWithRetry } from './work.js';

export { loadRecords, updateRecords, type RecordFile };

export const EVOLUTION_LAYERS = ['design', 'types', 'static-rules', 'runtime-checks', 'formal-models', 'review'] as const;

export type EvolutionLayer = typeof EVOLUTION_LAYERS[number];

export interface DetectorBacktest {
  readonly id: string;
  readonly ruleId: string;
  readonly recordedAt: string;
  readonly passed: boolean;
  readonly promoted: boolean;
  readonly sampleCount: number;
  readonly truePositives: number;
  readonly trueNegatives: number;
  readonly falsePositives: number;
  readonly falseNegatives: number;
  readonly causeId?: string;
}

export interface StructuralFix {
  readonly id: string;
  readonly causeId: string;
  readonly layer: EvolutionLayer;
  readonly recordedBy: string;
  readonly recordedAt: string;
  readonly summary: string;
  readonly ruleId?: string;
  readonly prNumber?: number;
  readonly commitSha?: string;
}

const COUNTS = ['sampleCount', 'truePositives', 'trueNegatives', 'falsePositives', 'falseNegatives'] as const;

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

function parseStableId(value: string, name: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(value)) throw new Error(`${name} must be a stable ID of up to 128 characters`);
  return value;
}

function parseRuleId(value: string, name: string): string {
  if (value.trim() === '') throw new Error(`${name} must be non-empty`);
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

function parseCommitSha(value: string, name: string): string {
  if (!/^[0-9a-f]{40}$/.test(value)) throw new Error(`${name} must be a 40-character lowercase commit SHA`);
  return value;
}

function parseLayer(value: string, name: string): EvolutionLayer {
  const layer = EVOLUTION_LAYERS.find((candidate) => candidate === value);
  if (layer === undefined) throw new Error(`${name} must be one of ${EVOLUTION_LAYERS.join(', ')}`);
  return layer;
}

function optional<K extends string, V>(key: K, value: string | undefined, parse: (value: string, name: string) => V, name: string): { readonly [key in K]?: V } {
  return (value === undefined ? {} : { [key]: parse(value, name) }) as { readonly [key in K]?: V };
}

function nextId(prefix: string, items: readonly { readonly id: string }[]): string {
  return `${prefix}-${1 + Math.max(0, ...items.map(({ id }) => Number(id.slice(prefix.length + 1))))}`;
}

function hasConsistentCounts(value: Partial<Record<typeof COUNTS[number], unknown>>): boolean {
  if (!COUNTS.every((name) => Number.isSafeInteger(value[name]) && Number(value[name]) >= 0)) return false;
  return Number(value.sampleCount) === Number(value.truePositives) + Number(value.trueNegatives)
    + Number(value.falsePositives) + Number(value.falseNegatives);
}

export function parseBacktestOrigin(input: { readonly at: string; readonly causeId?: string | undefined }): {
  readonly recordedAt: string;
  readonly causeId?: string;
} {
  return { recordedAt: parseUtc(input.at, '--at'), ...optional('causeId', input.causeId, parseStableId, '--cause') };
}

export interface DetectorBacktestInput {
  readonly ruleId: string;
  readonly recordedAt: string;
  readonly passed: boolean;
  readonly promoted: boolean;
  readonly sampleCount: number;
  readonly truePositives: number;
  readonly trueNegatives: number;
  readonly falsePositives: number;
  readonly falseNegatives: number;
  readonly causeId?: string | undefined;
}

export function addDetectorBacktest(items: readonly DetectorBacktest[], input: DetectorBacktestInput): Change<DetectorBacktest> {
  if (input.promoted && !input.passed) throw new Error('A failed backtest cannot be promoted');
  if (!hasConsistentCounts(input)) throw new Error('Backtest counts must be non-negative integers that add up to the sample count');
  const item: DetectorBacktest = {
    id: nextId('bt', items),
    ruleId: parseRuleId(input.ruleId, '--id'),
    passed: input.passed,
    promoted: input.promoted,
    sampleCount: input.sampleCount,
    truePositives: input.truePositives,
    trueNegatives: input.trueNegatives,
    falsePositives: input.falsePositives,
    falseNegatives: input.falseNegatives,
    ...parseBacktestOrigin({ at: input.recordedAt, causeId: input.causeId }),
  };
  return { items: [...items, item], item };
}

export function addStructuralFix(items: readonly StructuralFix[], input: {
  readonly causeId: string;
  readonly layer: string;
  readonly recordedBy: string;
  readonly recordedAt: string;
  readonly summary: string;
  readonly ruleId?: string | undefined;
  readonly pr?: string | undefined;
  readonly commitSha?: string | undefined;
}): Change<StructuralFix> {
  const item: StructuralFix = {
    id: nextId('fix', items),
    causeId: parseStableId(input.causeId, '--cause'),
    layer: parseLayer(input.layer, '--layer'),
    recordedBy: parseText(input.recordedBy, '--by'),
    recordedAt: parseUtc(input.recordedAt, '--at'),
    summary: parseText(input.summary, '--summary'),
    ...optional('ruleId', input.ruleId, parseRuleId, '--rule'),
    ...optional('prNumber', input.pr, parsePrNumber, '--pr'),
    ...optional('commitSha', input.commitSha, parseCommitSha, '--commit'),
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
    && parses(value.recordedAt, parseUtc);
}

function isDetectorBacktest(value: unknown): value is DetectorBacktest {
  return isIdentified(value, 'bt') && parses(value.ruleId, parseRuleId) && absentOr(value.causeId, parseStableId)
    && typeof value.passed === 'boolean' && typeof value.promoted === 'boolean' && (value.passed || !value.promoted)
    && hasConsistentCounts(value);
}

function isStructuralFix(value: unknown): value is StructuralFix {
  return isIdentified(value, 'fix') && parses(value.causeId, parseStableId) && parses(value.layer, parseLayer)
    && parses(value.recordedBy, parseText) && parses(value.summary, parseText)
    && absentOr(value.ruleId, parseRuleId) && isPrNumber(value.prNumber) && absentOr(value.commitSha, parseCommitSha);
}

export function defaultBacktestStorePath(evidenceDir: string): string {
  return join(evidenceDir, 'backtests.json');
}

export function defaultStructuralFixStorePath(evidenceDir: string): string {
  return join(evidenceDir, 'structural-fixes.json');
}

export const backtestFile: RecordFile<DetectorBacktest> = { path: defaultBacktestStorePath, isItem: isDetectorBacktest };
export const structuralFixFile: RecordFile<StructuralFix> = { path: defaultStructuralFixStorePath, isItem: isStructuralFix };

export async function withBacktestRecorder<T>(
  evidenceDir: string,
  run: (record: (input: DetectorBacktestInput) => Promise<DetectorBacktest>) => Promise<T>,
  lockTimeoutMs = 5000,
): Promise<T> {
  const lock = await acquireWorkLockWithRetry(evidenceDir, 'work', lockTimeoutMs);
  try {
    const existing = (await loadRecords(evidenceDir, backtestFile)).items;
    return await run(async (input) => {
      const { items, item } = addDetectorBacktest(existing, input);
      await writeJsonAtomic(backtestFile.path(evidenceDir), { version: 1, items });
      return item;
    });
  } finally {
    await releaseLock(lock);
  }
}
