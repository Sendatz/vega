import type { FeatureOracle } from '../core/feature-oracle.js';
import { exerciseResult, wantsObservation } from './exercise-result.js';
import type { StepOutcome } from './service-outcome.js';

const TAIL_CHARS = 2_048;

export async function assessExercise(
  outcome: StepOutcome,
  oracle: FeatureOracle,
  timeoutMs: number,
  readObserved: () => Promise<Uint8Array | undefined>,
): Promise<ReturnType<typeof exerciseResult>> {
  const { evidence, signal, stoppedByRunner } = outcome;
  if (evidence.timedOut) return exerciseResult(outcome, timeoutMs, oracle, undefined);
  if (signal !== null) return { reasons: [`Exercise ended with signal ${signal}.`], matchedBefore: false };
  if (stoppedByRunner) return { reasons: ['Exercise was stopped by the runner.'], matchedBefore: false };

  const tail = outcome.tail.slice(-TAIL_CHARS).trim();
  if (evidence.exitCode === null) {
    const reason = tail ? `Exercise ended without an exit status: ${tail}` : 'Exercise ended without an exit status.';
    return { reasons: [reason], matchedBefore: false };
  }
  const bytes = wantsObservation(outcome, oracle) ? await readObserved() : undefined;
  return exerciseResult({ ...outcome, tail }, timeoutMs, oracle, bytes);
}
