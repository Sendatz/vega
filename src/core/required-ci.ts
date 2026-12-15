export interface RequiredCiRun {
  readonly name: string;
  readonly headSha: string;
  readonly attempt: number;
  readonly status: 'queued' | 'in_progress' | 'completed';
  readonly conclusion: string | null;
}

export type RequiredCheckState = 'passed' | 'pending' | 'failed' | 'unproven' | 'missing';

type RunState = Exclude<RequiredCheckState, 'missing'>;

const PRECEDENCE: readonly RunState[] = ['failed', 'pending', 'unproven', 'passed'];

function runState(run: RequiredCiRun): RunState {
  if (run.status !== 'completed') return 'pending';
  if (run.conclusion === 'success') return 'passed';
  if (run.conclusion === 'failure' || run.conclusion === 'timed_out') return 'failed';
  return 'unproven';
}

export function requiredCheckState(
  runs: readonly RequiredCiRun[],
  name: string,
  headSha: string,
): RequiredCheckState {
  const kept = runs.filter((run) => run.name === name && run.headSha === headSha);
  if (kept.length === 0) return 'missing';
  const latest = kept.reduce((max, run) => Math.max(max, run.attempt), Number.NEGATIVE_INFINITY);
  const states = new Set(kept.filter((run) => run.attempt === latest).map(runState));
  return PRECEDENCE.find((state) => states.has(state)) ?? 'unproven';
}

export type RequiredCheckList =
  | { readonly kind: 'names'; readonly names: readonly [string, ...string[]] }
  | { readonly kind: 'none' }
  | { readonly kind: 'unreadable'; readonly reason: string };

export type RequiredCiRead =
  | { readonly kind: 'runs'; readonly runs: readonly RequiredCiRun[] }
  | { readonly kind: 'unreadable'; readonly reason: string };

export interface RequiredCheckResult {
  readonly name: string;
  readonly state: RequiredCheckState;
}

export type RequiredCiVerdict =
  | { readonly status: 'list-unreadable' | 'runs-unreadable'; readonly reason: string }
  | { readonly status: 'none-required' }
  | { readonly status: RequiredCheckState; readonly checks: readonly RequiredCheckResult[] };

const VERDICT_PRECEDENCE: readonly RequiredCheckState[] = [
  'failed',
  'pending',
  'missing',
  'unproven',
  'passed',
];

export function classifyRequiredCi(
  list: RequiredCheckList,
  read: RequiredCiRead,
  headSha: string,
): RequiredCiVerdict {
  if (list.kind === 'unreadable') return { status: 'list-unreadable', reason: list.reason };
  if (list.kind === 'none') return { status: 'none-required' };
  if (read.kind === 'unreadable') return { status: 'runs-unreadable', reason: read.reason };
  const checks = [...new Set(list.names)].map((name) => ({
    name,
    state: requiredCheckState(read.runs, name, headSha),
  }));
  const states = new Set(checks.map((check) => check.state));
  const status = VERDICT_PRECEDENCE.find((state) => states.has(state)) ?? 'passed';
  return { status, checks };
}
