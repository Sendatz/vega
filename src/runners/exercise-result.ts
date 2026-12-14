import type { FeatureOracle } from '../core/feature-oracle.js';
import { canonicalValue } from '../core/feature-plan.js';
import { parseObservedBytes } from '../core/observation-bytes.js';
import { INEXACT_NUMBER } from '../core/observation-json.js';
import type { StepOutcome } from './service-outcome.js';

interface ExerciseResult {
  readonly reasons: readonly string[];
  readonly observed?: unknown;
  readonly matchedBefore: boolean;
}

export function wantsObservation(outcome: StepOutcome, oracle: FeatureOracle): boolean {
  const { timedOut, exitCode } = outcome.evidence;
  return !timedOut && (exitCode === 0 || (exitCode === 1 && oracle.before !== undefined));
}

export function exerciseResult(
  outcome: StepOutcome, timeoutMs: number, oracle: FeatureOracle, bytes: Uint8Array | undefined,
): ExerciseResult {
  const { timedOut, exitCode } = outcome.evidence;
  const reasons: string[] = [];
  if (timedOut) reasons.push(`Exercise exceeded ${timeoutMs}ms.`);
  else if (exitCode !== 0) reasons.push(`Exercise exited with ${String(exitCode)}: ${outcome.tail.trim()}`);
  if (!wantsObservation(outcome, oracle)) return { reasons, matchedBefore: false };

  const parsed = bytes === undefined ? undefined : parseObservedBytes(bytes);
  if (parsed === undefined) {
    return { reasons: [...reasons, 'Exercise did not write observed JSON.'], matchedBefore: false };
  }
  if (!parsed.ok) {
    const problem = parsed.problem === 'syntax' ? 'is malformed.' : INEXACT_NUMBER;
    return { reasons: [...reasons, `Observed JSON ${problem}`], matchedBefore: false };
  }

  const observed = parsed.value;
  const failedOnBase = exitCode === 1 ? oracle.before : undefined;
  const wanted = failedOnBase === undefined ? oracle.expected : failedOnBase.value;
  const matches = canonicalValue(observed) === canonicalValue(wanted);
  if (!matches) {
    const target = failedOnBase === undefined ? 'expected value' : 'approved before observation';
    reasons.push(`Observed JSON does not match the ${target}.`);
  }
  return { reasons, observed, matchedBefore: matches && failedOnBase !== undefined };
}
