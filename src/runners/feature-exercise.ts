import { mkdir, readFile, rm } from 'node:fs/promises';
import type { FeatureOracle } from '../core/feature-oracle.js';
import type { VerifyDriverSpec } from '../types.js';
import { assessExercise } from './exercise-observation.js';
import { requiredArtifacts } from './feature-artifacts.js';
import type { FeatureDriverArtifact } from './feature-driver-types.js';
import type { FeatureEnvironment } from './feature-environment.js';
import { boundedTimeout } from './feature-ready.js';
import { runStep } from './feature-step.js';
import type { FeatureDriverStep, StepOutcome } from './service-outcome.js';

interface FeatureExerciseInput {
  readonly tree: string;
  readonly driver: VerifyDriverSpec;
  readonly environment: FeatureEnvironment;
  readonly oracle: FeatureOracle;
}

type FeatureExerciseResult = Awaited<ReturnType<typeof assessExercise>> & {
  readonly step?: FeatureDriverStep;
  readonly artifacts: readonly FeatureDriverArtifact[];
};

function runFailure(error: unknown): string {
  return `Driver run failed: ${error instanceof Error ? error.message : String(error)}`;
}

async function readObserved(path: string): Promise<Uint8Array | undefined> {
  try {
    return await readFile(path);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function runFeatureExercise(input: FeatureExerciseInput): Promise<FeatureExerciseResult> {
  const { tree, driver, environment, oracle } = input;
  const { evidenceDir, exerciseEnv, observedPath } = environment;
  const timeoutMs = boundedTimeout(driver);
  let outcome: StepOutcome;
  try {
    await rm(evidenceDir, { recursive: true, force: true });
    await mkdir(evidenceDir, { mode: 0o700 });
    outcome = await runStep(driver.exercise, tree, exerciseEnv, timeoutMs);
  } catch (error) {
    return { matchedBefore: false, reasons: [runFailure(error)], artifacts: [] };
  }

  const step = outcome.evidence;
  const assessment = await assessExercise(outcome, oracle, timeoutMs, () => readObserved(observedPath))
    .catch((error: unknown) => {
      const reasons = step.exitCode === 1 ? [`Exercise exited with 1: ${outcome.tail.trim()}`] : [];
      return { matchedBefore: false, reasons: [...reasons, runFailure(error)] };
    });

  try {
    const { artifacts } = await requiredArtifacts(evidenceDir, driver.evidenceGlob ?? []);
    return { step, ...assessment, artifacts };
  } catch (error) {
    return { step, ...assessment, matchedBefore: false, reasons: [...assessment.reasons, runFailure(error)], artifacts: [] };
  }
}
