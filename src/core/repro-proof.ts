import type { ReproProof, TestExecutionEvidence, WorkKind } from '../types.js';
import { reproExercises } from './repro-exercise.js';
import { fixedTestsMatch } from './work.js';
import type { ReproRun } from './work.js';

export interface ReproRerun {
  readonly run: ReproRun;
  readonly execution: TestExecutionEvidence;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
}

export type ReproProofGap =
  | 'command'
  | 'isolation'
  | 'no-base-failure'
  | 'no-base-pass'
  | 'base'
  | 'timed-out'
  | 'signal'
  | 'exit'
  | 'truncated'
  | 'not-exercised'
  | 'fixed-tests';

export function reproProofGap(
  recorded: ReproProof,
  rerun: ReproRerun,
  needsReport: boolean,
  context: { readonly kind: WorkKind; readonly recordedBaseIsAncestor?: boolean },
): ReproProofGap | undefined {
  const { run } = rerun;
  if (recorded.command.length === 0
    || recorded.command.length !== run.command.length
    || recorded.command.some((arg, index) => arg !== run.command[index])) return 'command';

  if (recorded.isolated !== run.isolated) return 'isolation';

  const { exitCode, expectation } = recorded;
  if (context.kind === 'bug' && (expectation !== 'fail'
    || !Number.isSafeInteger(exitCode)
    || exitCode <= 0
    || exitCode === 126
    || exitCode === 127)) return 'no-base-failure';
  if (context.kind === 'change' && (expectation !== 'pass' || exitCode !== 0)) return 'no-base-pass';

  if (recorded.baseSha !== run.baseSha && context.recordedBaseIsAncestor !== true) return 'base';
  if (run.timedOut) return 'timed-out';
  if (run.signal !== undefined && run.signal !== null) return 'signal';
  if (run.exitCode !== 0) return 'exit';
  if (rerun.stdoutTruncated || rerun.stderrTruncated) return 'truncated';
  if (!reproExercises(run.command, rerun.execution, needsReport)) return 'not-exercised';
  if (!fixedTestsMatch(recorded, run.fixedTests, run)) return 'fixed-tests';
  return undefined;
}
