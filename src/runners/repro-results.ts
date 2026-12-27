import { nodeReproTapTargets } from './repro-tap-targets.js';
import { classifyTestExecution } from './test-evidence.js';

export interface ReproObservation {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

type CandidateRole = 'regression' | 'acceptance';

export type ReproAssessment =
  | { readonly kind: 'pass' }
  | { readonly kind: 'fail'; readonly failed: readonly CandidateRole[] }
  | { readonly kind: 'hold'; readonly reason: string };

interface ReproResultsInput {
  readonly regressionName: string;
  readonly acceptanceName: string;
  readonly before?: ReproObservation;
  readonly regression?: ReproObservation;
  readonly acceptance?: ReproObservation;
}

type Outcome = 'pass' | 'fail' | 'unusable';

function isLabel(name: unknown): boolean {
  return typeof name === 'string' && name !== '' && name === name.trim() && !/[\r\n\u2028\u2029]/.test(name);
}

// Node's TAP reporter escapes control codes 8 to 13 before backslashes, so a tab and a literal \t print alike.
// UTF-8 output also turns each lone surrogate into U+FFFD, the same text as a literal replacement character.
const SHARED_TAP_SPELLING = /[\x08-\x0d\ufffd\p{Surrogate}]|\\[btnvfr]/u;

function printedTapName(name: string): string | undefined {
  return SHARED_TAP_SPELLING.test(name) ? undefined : name.replace(/[\\#]/g, '\\$&');
}

function readOutcome(run: ReproObservation | undefined, printedName: string): Outcome {
  if (!run) return 'unusable';
  const { exitCode, signal, timedOut, stdoutTruncated, stderrTruncated, stdout, stderr } = run;
  if (exitCode !== 0 && exitCode !== 1 || signal !== null || timedOut !== false
    || stdoutTruncated !== false || stderrTruncated !== false
    || typeof stdout !== 'string' || stderr !== '') return 'unusable';
  const execution = classifyTestExecution({ exitCode, stdout, stderr });
  if (execution.status !== (exitCode === 0 ? 'success' : 'failure')
    || execution.total !== 1 || execution.skipped !== 0) return 'unusable';
  const targets = nodeReproTapTargets(stdout, execution, () => false);
  if (targets?.length !== 1 || targets[0] !== printedName) return 'unusable';
  return exitCode === 0 ? 'pass' : 'fail';
}

function hold(reason: string): ReproAssessment {
  return { kind: 'hold', reason };
}

export function assessReproResults(input: ReproResultsInput): ReproAssessment {
  const { regressionName, acceptanceName } = input;
  if (!isLabel(regressionName) || !isLabel(acceptanceName) || regressionName === acceptanceName) {
    return hold('invalid test names');
  }
  const printedRegression = printedTapName(regressionName);
  const printedAcceptance = printedTapName(acceptanceName);
  if (printedRegression === undefined || printedAcceptance === undefined) {
    return hold('test names are ambiguous in TAP output');
  }
  if (readOutcome(input.before, printedRegression) !== 'fail') {
    return hold('base run did not show the regression assertion failure');
  }
  const regression = readOutcome(input.regression, printedRegression);
  if (regression === 'unusable') return hold('regression run is missing or unusable');
  const acceptance = readOutcome(input.acceptance, printedAcceptance);
  if (acceptance === 'unusable') return hold('acceptance run is missing or unusable');
  const failed: CandidateRole[] = [];
  if (regression === 'fail') failed.push('regression');
  if (acceptance === 'fail') failed.push('acceptance');
  return failed.length === 0 ? { kind: 'pass' } : { kind: 'fail', failed };
}
