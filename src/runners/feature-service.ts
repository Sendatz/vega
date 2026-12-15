import type { VerifyDriverSpec } from '../types.js';
import type { MutableSteps } from './driver-evidence.js';
import type { FeatureEnvironment } from './feature-environment.js';
import { boundedTimeout, diagnoseFeature, type ReadinessClock } from './feature-ready.js';
import { runStep, startStep, type RunningStep } from './feature-step.js';
import { serviceFailure, type Shutdown } from './service-outcome.js';

interface FeatureServiceInput {
  readonly operation: Shutdown['operation'];
  readonly driver: VerifyDriverSpec;
  readonly tree: string;
  readonly environment: FeatureEnvironment;
  readonly readinessClock?: ReadinessClock;
}

type ServiceSteps = Pick<MutableSteps, 'start' | 'diagnose' | 'teardown'>;

interface FeatureServiceResult<T> {
  readonly value?: T;
  readonly steps: Readonly<ServiceSteps>;
  readonly reasons: readonly string[];
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function withFeatureService<T>(
  input: FeatureServiceInput,
  exercise: () => Promise<T>,
): Promise<FeatureServiceResult<T>> {
  const { operation, driver, tree, environment } = input;
  const timeoutMs = boundedTimeout(driver);
  const steps: ServiceSteps = {};
  const reasons: string[] = [];
  const result: { value?: T } = {};
  let service: RunningStep | undefined;
  try {
    const { serviceEnv } = environment;
    if (driver.start !== undefined) service = startStep(driver.start, tree, serviceEnv, 4 * timeoutMs);
    const diagnose = driver.diagnose;
    if (diagnose !== undefined) {
      const probe = await diagnoseFeature({
        timeoutMs,
        probe: (remainingMs) => runStep(diagnose, tree, serviceEnv, remainingMs),
        ...(service === undefined ? {} : { serviceExited: service.exited }),
        ...(input.readinessClock === undefined ? {} : { clock: input.readinessClock }),
      });
      steps.diagnose = probe.evidence;
      if (!probe.ready) reasons.push(probe.reason);
    }
    if (reasons.length === 0) result.value = await exercise();
  } catch (error) {
    reasons.push(`Driver run failed: ${message(error)}`);
  } finally {
    const endedEarly = service?.exited() === true;
    let teardown: string | undefined;
    try {
      teardown = driver.teardown;
      if (teardown !== undefined) {
        const { evidence, tail } = await runStep(teardown, tree, environment.env, timeoutMs);
        steps.teardown = evidence;
        if (evidence.timedOut) reasons.push(`Teardown exceeded ${timeoutMs}ms.`);
        else if (evidence.exitCode !== 0) reasons.push(`Teardown exited with ${String(evidence.exitCode)}: ${tail.trim()}`);
      }
    } catch (error) {
      reasons.push(`Teardown failed: ${message(error)}`);
    } finally {
      if (service !== undefined) {
        const stopped = await service.stop();
        steps.start = stopped.evidence;
        const failure = serviceFailure(stopped, {
          operation, endedEarly, teardown: steps.teardown, teardownDeclared: teardown !== undefined,
        });
        if (failure !== undefined) reasons.push(failure);
      }
    }
  }
  return { ...result, steps, reasons };
}
