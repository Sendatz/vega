import type { FeatureDriverEvidence } from './driver-evidence.js';
import { requiredArtifacts } from './feature-artifacts.js';
import { runFeatureExercise } from './feature-exercise.js';
import { withFeatureService } from './feature-service.js';
import { artifactFailures } from './retained-artifacts.js';

type FeatureSessionInput = Parameters<typeof withFeatureService>[0] & Parameters<typeof runFeatureExercise>[0];

type FeatureSessionResult = Pick<FeatureDriverEvidence, 'steps' | 'reasons' | 'artifacts' | 'observed'>
  & { readonly matchedBefore: boolean };

export async function runFeatureSession(input: FeatureSessionInput): Promise<FeatureSessionResult> {
  const service = await withFeatureService(input, () => runFeatureExercise(input));
  const exercised = service.value;
  const reasons = [...(exercised?.reasons ?? []), ...service.reasons];
  if (exercised?.step === undefined) {
    return { steps: service.steps, reasons, artifacts: [], matchedBefore: false };
  }

  const evidence = {
    steps: { ...service.steps, exercise: exercised.step },
    matchedBefore: exercised.matchedBefore,
    ...('observed' in exercised ? { observed: exercised.observed } : {}),
  };
  let final: Awaited<ReturnType<typeof requiredArtifacts>>;
  try {
    final = await requiredArtifacts(input.environment.evidenceDir, input.driver.evidenceGlob ?? []);
  } catch (error) {
    reasons.push(`Artifact check failed: ${error instanceof Error ? error.message : String(error)}`);
    return { ...evidence, reasons, artifacts: [] };
  }
  return { ...evidence, reasons: [...reasons, ...artifactFailures(exercised, final)], artifacts: final.artifacts };
}
