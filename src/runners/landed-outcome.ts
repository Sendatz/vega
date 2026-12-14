import { constants } from 'node:os';
import { canonicalValue, type PlannedFeature } from '../core/feature-plan.js';
import type { FeatureDriverEvidence, FeatureDriverSteps } from './driver-evidence.js';

const SIGTERM_EXIT_CODE = 128 + constants.signals.SIGTERM;

interface LandedOutcome {
  readonly status: 'passed' | 'regressed' | 'not-proven';
  readonly reasons: readonly string[];
}

function stepFailure(steps: FeatureDriverSteps): string | undefined {
  if (steps.exercise === undefined) return 'The exercise did not run.';
  for (const name of ['start', 'diagnose', 'exercise', 'teardown'] as const) {
    const step = steps[name];
    if (step === undefined) continue;
    if (step.timedOut) return `The ${name} step timed out.`;
    if (name === 'start') {
      if (step.exitCode === null) continue;
      if (step.exitCode === SIGTERM_EXIT_CODE && steps.teardown?.exitCode === 0) continue;
    }
    if (step.exitCode === null) return `The ${name} step ended without an exit code.`;
    if (step.exitCode !== 0) return `The ${name} step exited with ${step.exitCode}.`;
  }
  return undefined;
}

export function landedOutcome({ requirement }: PlannedFeature, features: readonly FeatureDriverEvidence[]): LandedOutcome {
  const { featureId, driverId, scenario, expected } = requirement;
  const matches = features.filter((feature) => feature.featureId === featureId);
  const [evidence] = matches;

  function failure(status: 'regressed' | 'not-proven', reason: string): LandedOutcome {
    const details = matches.flatMap((feature) => feature.reasons).map((message) => message.trim()).filter(Boolean);
    const reasons = new Set([reason, ...details]);
    return { status, reasons: [...reasons].map((message) => `${featureId}: ${message}`) };
  }

  if (evidence === undefined) return failure('not-proven', 'No evidence was reported.');
  if (matches.length > 1) return failure('not-proven', 'Duplicate evidence was reported.');
  if (evidence.driverId !== driverId) return failure('not-proven', 'The driver differs from the planned driver.');
  if (evidence.scenario !== scenario) return failure('not-proven', 'The scenario differs from the planned scenario.');
  if (!evidence.required) return failure('not-proven', 'The feature was not marked as required.');
  if (evidence.status === 'blocked') return failure('not-proven', 'The driver was blocked.');

  if (evidence.steps.exercise?.exitCode === 1) return failure('regressed', 'Exercise exited with 1.');
  if (evidence.observed !== undefined && canonicalValue(evidence.observed) !== expected) {
    return failure('regressed', 'Observed JSON does not match the expected value.');
  }

  const problem = stepFailure(evidence.steps);
  if (problem !== undefined) return failure('not-proven', problem);
  if (evidence.observed === undefined) return failure('not-proven', 'The observation is missing.');
  if (evidence.status !== 'pass' || evidence.reasons.length > 0) {
    return failure('not-proven', 'The driver did not report a clean pass.');
  }
  return { status: 'passed', reasons: [] };
}
