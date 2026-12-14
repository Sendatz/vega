import { constants } from 'node:os';

const REQUESTABLE_SIGNALS: ReadonlySet<NodeJS.Signals> = new Set(['SIGTERM', 'SIGINT', 'SIGKILL']);
const SIGTERM_EXIT_CODE = 128 + constants.signals.SIGTERM;

export interface FeatureDriverStep {
  readonly command: string;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly stdoutSha256: string;
  readonly stderrSha256: string;
}

export interface StepOutcome {
  readonly evidence: FeatureDriverStep;
  readonly tail: string;
  readonly signal: NodeJS.Signals | null;
  readonly stoppedByRunner: boolean;
}

export interface Shutdown {
  readonly endedEarly: boolean;
  readonly operation: 'baseline' | 'change';
  readonly teardown: FeatureDriverStep | undefined;
  readonly teardownDeclared: boolean;
}

export function serviceFailure(outcome: StepOutcome, shutdown: Shutdown): string | undefined {
  const { timedOut, exitCode } = outcome.evidence;
  const { endedEarly, operation, teardown, teardownDeclared } = shutdown;
  if (timedOut) return 'Service exceeded its lifetime limit.';
  if (exitCode === SIGTERM_EXIT_CODE && !endedEarly && operation === 'change' && teardown?.exitCode === 0) return undefined;
  if (exitCode !== null && exitCode !== 0) return `Service exited with ${exitCode}.`;
  if (exitCode === 0) return endedEarly ? 'Service exited before teardown; the start command must stay in the foreground.' : undefined;
  if (outcome.signal === null) return 'Service ended without an exit status.';
  if (outcome.stoppedByRunner) return undefined;
  const requested = !endedEarly && teardownDeclared && REQUESTABLE_SIGNALS.has(outcome.signal);
  return requested ? undefined : 'Service exited with a signal.';
}
