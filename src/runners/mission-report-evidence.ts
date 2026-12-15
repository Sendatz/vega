import type { TestExecutionEvidence, TestExecutionFormat, TestExecutionStatus } from '../types.js';

export type ReportedExecution =
  | { readonly kind: 'evidence'; readonly execution: TestExecutionEvidence }
  | { readonly kind: 'missing' }
  | { readonly kind: 'invalid' };

const COUNT_KEYS = ['total', 'passed', 'failed', 'skipped', 'cancelled'] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStatus(value: unknown): value is TestExecutionStatus {
  return value === 'success' || value === 'failure' || value === 'skipped' || value === 'unknown' || value === 'not-run';
}

function isFormat(value: unknown): value is TestExecutionFormat {
  return value === 'tap' || value === 'node-spec' || value === 'jest' || value === 'vitest';
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function evidenceFrom(value: Record<string, unknown>): TestExecutionEvidence | undefined {
  const { status, format } = value;
  if (!isStatus(status)) return undefined;
  if (format !== undefined && !isFormat(format)) return undefined;
  const counts: Partial<Record<(typeof COUNT_KEYS)[number], number>> = {};
  for (const key of COUNT_KEYS) {
    const count = value[key];
    if (count === undefined) continue;
    if (!isCount(count)) return undefined;
    counts[key] = count;
  }
  return {
    status,
    ...(format === undefined ? {} : { format }),
    ...counts,
  };
}

export function reportedExecution(text: string): ReportedExecution {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: 'invalid' };
  }
  if (!isPlainObject(parsed)) return { kind: 'invalid' };
  if (!Object.hasOwn(parsed, 'execution')) return { kind: 'missing' };
  const raw = parsed['execution'];
  if (!isPlainObject(raw)) return { kind: 'invalid' };
  const execution = evidenceFrom(raw);
  return execution === undefined ? { kind: 'invalid' } : { kind: 'evidence', execution };
}
