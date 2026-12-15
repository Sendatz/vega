import type { RequiredCiRun } from './required-ci.js';

export interface RollupEntry {
  readonly source: 'check-run' | 'status-context';
  readonly name: string;
  readonly workflowName: string | null;
  readonly status: string | null;
  readonly conclusion: string | null;
  readonly detailsUrl: string | null;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

export function recogniseRollupEntry(value: unknown): RollupEntry | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const typename = record['__typename'];
  const name = record['name'];
  const context = record['context'];
  if (typeof name === 'string' && (typename === undefined || typename === 'CheckRun')) {
    return {
      source: 'check-run',
      name,
      workflowName: text(record['workflowName']),
      status: text(record['status']),
      conclusion: text(record['conclusion']),
      detailsUrl: text(record['detailsUrl']),
      startedAt: text(record['startedAt']),
      completedAt: text(record['completedAt']),
    };
  }
  if (typeof context === 'string' && (typename === undefined || typename === 'StatusContext')) {
    return {
      source: 'status-context',
      name: context,
      workflowName: null,
      status: null,
      conclusion: text(record['state']),
      detailsUrl: text(record['targetUrl']),
      startedAt: text(record['startedAt']),
      completedAt: null,
    };
  }
  return undefined;
}

export interface RollupRun extends RequiredCiRun {
  readonly source: RollupEntry['source'];
  readonly workflowName: string | null;
  readonly detailsUrl: string | null;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
}

const CHECK_STATUS = new Map<string, RequiredCiRun['status']>([
  ['COMPLETED', 'completed'],
  ['IN_PROGRESS', 'in_progress'],
  ['QUEUED', 'queued'],
  ['REQUESTED', 'queued'],
  ['WAITING', 'queued'],
  ['PENDING', 'queued'],
]);

const CHECK_CONCLUSIONS = new Set([
  'SUCCESS',
  'FAILURE',
  'TIMED_OUT',
  'CANCELLED',
  'SKIPPED',
  'NEUTRAL',
  'ACTION_REQUIRED',
  'STARTUP_FAILURE',
  'STALE',
]);

const STATE_RUN = new Map<string, Pick<RequiredCiRun, 'status' | 'conclusion'>>([
  ['SUCCESS', { status: 'completed', conclusion: 'success' }],
  ['FAILURE', { status: 'completed', conclusion: 'failure' }],
  ['ERROR', { status: 'completed', conclusion: 'error' }],
  ['PENDING', { status: 'queued', conclusion: null }],
  ['EXPECTED', { status: 'queued', conclusion: null }],
]);

export function rollupRun(entry: RollupEntry, headSha: string): RollupRun | undefined {
  let outcome: Pick<RequiredCiRun, 'status' | 'conclusion'> | undefined;
  if (entry.source === 'check-run') {
    const status = entry.status === null ? undefined : CHECK_STATUS.get(entry.status);
    if (status === undefined) return undefined;
    const conclusion =
      entry.conclusion !== null && CHECK_CONCLUSIONS.has(entry.conclusion)
        ? entry.conclusion.toLowerCase()
        : null;
    outcome = { status, conclusion };
  } else {
    outcome = entry.conclusion === null ? undefined : STATE_RUN.get(entry.conclusion);
  }
  if (outcome === undefined) return undefined;
  return {
    name: entry.name,
    headSha,
    attempt: 0,
    status: outcome.status,
    conclusion: outcome.conclusion,
    source: entry.source,
    workflowName: entry.workflowName,
    detailsUrl: entry.detailsUrl,
    startedAt: entry.startedAt,
    completedAt: entry.completedAt,
  };
}

export type RollupRead =
  | { readonly kind: 'runs'; readonly runs: readonly RollupRun[] }
  | { readonly kind: 'unreadable'; readonly reason: string };

export function rollupRequiredCiRead(rollup: unknown, headSha: string): RollupRead {
  if (rollup === null) return { kind: 'runs', runs: [] };
  if (!Array.isArray(rollup)) {
    return { kind: 'unreadable', reason: 'statusCheckRollup is missing or not a list' };
  }

  const entries: readonly unknown[] = rollup;
  const runs: RollupRun[] = [];
  for (const value of entries) {
    const entry = recogniseRollupEntry(value);
    if (entry === undefined) continue;
    const run = rollupRun(entry, headSha);
    if (run !== undefined) runs.push(run);
  }
  return { kind: 'runs', runs };
}
