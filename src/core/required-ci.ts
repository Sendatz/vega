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
  const latest = Math.max(...kept.map((run) => run.attempt));
  const states = new Set(kept.filter((run) => run.attempt === latest).map(runState));
  return PRECEDENCE.find((state) => states.has(state)) ?? 'unproven';
}
