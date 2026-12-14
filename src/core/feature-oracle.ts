import { canonicalValue } from './feature-plan.js';
import { INEXACT_NUMBER, parseObservationJson } from './observation-json.js';

export type FeatureOracle = {
  readonly expected: unknown;
  readonly before?: { readonly value: unknown };
};

function rejection(subject: string, problem: 'syntax' | 'number'): string {
  return `${subject} ${problem === 'syntax' ? 'is not valid JSON.' : INEXACT_NUMBER}`;
}

export function featureOracle(
  operation: 'baseline' | 'change', expectedRaw: string, scenario: string | undefined, beforeRaw: string | undefined,
): FeatureOracle | string {
  const expected = parseObservationJson(expectedRaw);
  if (!expected.ok) return rejection('Expected value in trusted policy', expected.problem);
  if (operation === 'change') return { expected: expected.value };
  if ((scenario ?? '').trim() === '') return 'A baseline run needs a named scenario.';
  if (beforeRaw === undefined) return 'No approved before observation is fixed in trusted policy.';
  const before = parseObservationJson(beforeRaw);
  if (!before.ok) return rejection('Approved before observation', before.problem);
  if (canonicalValue(before.value) === canonicalValue(expected.value)) {
    return 'Approved before observation must differ from the expected value.';
  }
  return { expected: expected.value, before: { value: before.value } };
}
