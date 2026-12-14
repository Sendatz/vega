import { parseCostUsd } from './cli-cost-decimal.js';
import type { MeasuredCost } from './core/economics-store.js';

export type CostEntryName = 'run-id' | 'job-id' | 'attempt' | 'cost-usd';
export type CostEntryValues = { readonly [name in CostEntryName]?: readonly string[] };

const ENTRY_NAMES: readonly CostEntryName[] = ['run-id', 'job-id', 'attempt', 'cost-usd'];

function singleValue(values: CostEntryValues, name: CostEntryName): string {
  const given = values[name] ?? [];
  if (given.length > 1) throw new Error(`--${name} may be given only once`);
  const value = given[0];
  if (value === undefined || value.trim() === '') throw new Error(`--${name} is required`);
  return value;
}

function parseAttempt(value: string): number {
  const attempt = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(attempt) || attempt < 1) throw new Error('--attempt must be an integer of at least 1');
  return attempt;
}

export function parseCostEntry(values: CostEntryValues, operands: readonly string[]): MeasuredCost {
  if (operands.length > 0) throw new Error(`Unexpected argument: ${operands.join(' ')}`);
  const [runId, jobId, attempt, costUsd] = ENTRY_NAMES.map((name) => singleValue(values, name));
  return {
    runId: runId ?? '',
    jobId: jobId ?? '',
    attempt: parseAttempt(attempt ?? ''),
    costUsd: parseCostUsd(costUsd ?? ''),
  };
}
