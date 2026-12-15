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
