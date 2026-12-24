export type PriceTier = 'low' | 'reference';
export type Gate = 'legacy' | 'hardened';
export type Unknown<T> = T | null;

export interface ExperimentAttempt {
  readonly implementationUsd: Unknown<number>;
  readonly verificationUsd: Unknown<number>;
  readonly ciUsd: Unknown<number>;
  readonly humanMinutes: Unknown<number>;
  readonly firstFeedbackMs: Unknown<number>;
}

export interface ExperimentTrial {
  readonly taskId: string;
  readonly baseSha: string;
  readonly repeat: number;
  readonly model: string;
  readonly priceTier: PriceTier;
  readonly gate: Gate;
  readonly observationDays: number;
  readonly attempts: readonly ExperimentAttempt[];
  readonly accepted: boolean;
  readonly heldOutPassed: boolean;
  readonly regressed: boolean;
}

export interface Experiment {
  readonly trials: readonly ExperimentTrial[];
}

export interface ArmSummary {
  readonly priceTier: PriceTier;
  readonly gate: Gate;
  readonly model: string;
  readonly trials: number;
  readonly attempts: number;
  readonly retries: number;
  readonly firstPass: number;
  readonly firstPassRate: Unknown<number>;
  readonly successes: number;
  readonly wrongAccepts: number;
  readonly wrongRejects: number;
  readonly firstFeedbackMsMean: Unknown<number>;
  readonly humanMinutes: Unknown<number>;
  readonly implementationUsd: Unknown<number>;
  readonly verificationUsd: Unknown<number>;
  readonly ciUsd: Unknown<number>;
  readonly totalUsd: Unknown<number>;
  readonly costPerSuccessUsd: Unknown<number>;
}

export interface ExperimentComparison {
  readonly observationDays: number;
  readonly pairedTrials: number;
  readonly arms: readonly ArmSummary[];
}

interface ArmTrials {
  readonly priceTier: PriceTier;
  readonly gate: Gate;
  readonly trials: readonly ExperimentTrial[];
}

interface MatchedExperiment {
  readonly observationDays: number;
  readonly pairedTrials: number;
  readonly arms: readonly ArmTrials[];
}

const armOrder: readonly (readonly [PriceTier, Gate])[] = [
  ['low', 'legacy'],
  ['low', 'hardened'],
  ['reference', 'legacy'],
  ['reference', 'hardened'],
];

function denseArray(value: unknown, path: string): readonly unknown[] {
  if (!Array.isArray(value) || value.length === 0) return fail(path, 'a non-empty array');
  for (let index = 0; index < value.length; index++) {
    if (!(index in value)) return fail(`${path}[${index}]`, 'present (sparse arrays are not allowed)');
  }
  return value;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(path: string, expected: string): never {
  throw new Error(`invalid experiment: ${path} must be ${expected}`);
}

function text(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.trim() === '') return fail(path, 'a non-blank string');
  return value;
}

function flag(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') return fail(path, 'a boolean');
  return value;
}

function nonNegative(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return fail(path, 'a finite non-negative number');
  }
  return value;
}

function knownOrNull(value: unknown, path: string): Unknown<number> {
  return value === null ? null : nonNegative(value, path);
}

function parseAttempt(value: unknown, path: string): ExperimentAttempt {
  if (!isRecord(value)) return fail(path, 'an object');
  return {
    implementationUsd: knownOrNull(value['implementationUsd'], `${path}.implementationUsd`),
    verificationUsd: knownOrNull(value['verificationUsd'], `${path}.verificationUsd`),
    ciUsd: knownOrNull(value['ciUsd'], `${path}.ciUsd`),
    humanMinutes: knownOrNull(value['humanMinutes'], `${path}.humanMinutes`),
    firstFeedbackMs: knownOrNull(value['firstFeedbackMs'], `${path}.firstFeedbackMs`),
  };
}

function parseTrial(value: unknown, path: string): ExperimentTrial {
  if (!isRecord(value)) return fail(path, 'an object');
  const { priceTier, gate, repeat, observationDays, attempts } = value;
  if (priceTier !== 'low' && priceTier !== 'reference') return fail(`${path}.priceTier`, '"low" or "reference"');
  if (gate !== 'legacy' && gate !== 'hardened') return fail(`${path}.gate`, '"legacy" or "hardened"');
  if (typeof repeat !== 'number' || !Number.isInteger(repeat) || repeat < 0) {
    return fail(`${path}.repeat`, 'a non-negative integer');
  }
  const days = nonNegative(observationDays, `${path}.observationDays`);
  if (days === 0) return fail(`${path}.observationDays`, 'positive');
  const attemptList = denseArray(attempts, `${path}.attempts`);
  return {
    taskId: text(value['taskId'], `${path}.taskId`),
    baseSha: text(value['baseSha'], `${path}.baseSha`),
    repeat,
    model: text(value['model'], `${path}.model`),
    priceTier,
    gate,
    observationDays: days,
    attempts: attemptList.map((attempt, index) => parseAttempt(attempt, `${path}.attempts[${index}]`)),
    accepted: flag(value['accepted'], `${path}.accepted`),
    heldOutPassed: flag(value['heldOutPassed'], `${path}.heldOutPassed`),
    regressed: flag(value['regressed'], `${path}.regressed`),
  };
}

function pairKey(trial: ExperimentTrial): string {
  return JSON.stringify([trial.taskId, trial.baseSha, trial.repeat]);
}

function decodeRows(input: unknown): Experiment {
  if (!isRecord(input)) return fail('input', 'an object');
  const trials = denseArray(input['trials'], 'trials');
  return { trials: trials.map((trial, index) => parseTrial(trial, `trials[${index}]`)) };
}

function sumKnown(values: readonly Unknown<number>[]): Unknown<number> {
  const known: number[] = [];
  for (const value of values) {
    if (value === null) return null;
    known.push(value);
  }
  // Ascending order makes the float sum independent of input order.
  known.sort((a, b) => a - b);
  let total = 0;
  for (const value of known) total += value;
  if (!Number.isFinite(total)) throw new Error('unrepresentable experiment: total exceeds the finite number range');
  return total;
}

function meanKnown(values: readonly Unknown<number>[]): Unknown<number> {
  const known: number[] = [];
  for (const value of values) {
    if (value === null) return null;
    known.push(value);
  }
  if (known.length === 0) return null;
  known.sort((a, b) => a - b);
  let mean = 0;
  known.forEach((value, index) => {
    mean += (value - mean) / (index + 1);
  });
  return mean;
}

function ratio(numerator: Unknown<number>, denominator: number): Unknown<number> {
  if (numerator === null || denominator === 0) return null;
  return numerator / denominator;
}

function summarizeArm(priceTier: PriceTier, gate: Gate, trials: readonly ExperimentTrial[]): ArmSummary {
  const attempts = trials.flatMap((trial) => trial.attempts);
  const totalOf = (pick: (attempt: ExperimentAttempt) => Unknown<number>): Unknown<number> =>
    sumKnown(attempts.map(pick));
  const implementationUsd = totalOf((a) => a.implementationUsd);
  const verificationUsd = totalOf((a) => a.verificationUsd);
  const ciUsd = totalOf((a) => a.ciUsd);
  const totalUsd = sumKnown([implementationUsd, verificationUsd, ciUsd]);
  const clean = (trial: ExperimentTrial): boolean => trial.heldOutPassed && !trial.regressed;
  const successes = trials.filter((trial) => trial.accepted && clean(trial)).length;
  const firstPass = trials.filter((trial) => trial.attempts.length === 1 && trial.accepted).length;
  const firstFeedbackMsMean = meanKnown(trials.map((trial) => trial.attempts[0]?.firstFeedbackMs ?? null));
  return {
    priceTier,
    gate,
    model: trials[0]?.model ?? '',
    trials: trials.length,
    attempts: attempts.length,
    retries: attempts.length - trials.length,
    firstPass,
    firstPassRate: ratio(firstPass, trials.length),
    successes,
    wrongAccepts: trials.filter((trial) => trial.accepted && !clean(trial)).length,
    wrongRejects: trials.filter((trial) => !trial.accepted && clean(trial)).length,
    firstFeedbackMsMean,
    humanMinutes: totalOf((a) => a.humanMinutes),
    implementationUsd,
    verificationUsd,
    ciUsd,
    totalUsd,
    costPerSuccessUsd: ratio(totalUsd, successes),
  };
}

function matchArms(trials: readonly ExperimentTrial[]): MatchedExperiment {
  const horizon = trials[0]?.observationDays ?? 0;
  if (trials.some((trial) => trial.observationDays !== horizon)) {
    throw new Error('mismatched experiment: observationDays differ between trials');
  }
  const arms = armOrder.flatMap(([priceTier, gate]) => {
    const armTrials = trials.filter((trial) => trial.priceTier === priceTier && trial.gate === gate);
    return armTrials.length === 0 ? [] : [{ priceTier, gate, trials: armTrials }];
  });
  const tierModels = new Map<PriceTier, string>();
  let cohort: readonly string[] | undefined;
  for (const arm of arms) {
    const label = `${arm.priceTier}/${arm.gate}`;
    const keys = arm.trials.map(pairKey);
    if (new Set(keys).size !== keys.length) {
      throw new Error(`mismatched experiment: duplicate task/base/repeat in arm ${label}`);
    }
    const models = new Set(arm.trials.map((trial) => trial.model));
    const model = [...models][0] ?? '';
    if (models.size !== 1 || (tierModels.get(arm.priceTier) ?? model) !== model) {
      throw new Error(`mismatched experiment: arm ${label} must use one model per price tier`);
    }
    tierModels.set(arm.priceTier, model);
    const sorted = [...keys].sort();
    if (cohort !== undefined && (sorted.length !== cohort.length || sorted.some((key, i) => key !== cohort?.[i]))) {
      throw new Error(`mismatched experiment: arm ${label} does not cover the same task/base/repeat set`);
    }
    cohort ??= sorted;
  }
  return { observationDays: horizon, pairedTrials: cohort?.length ?? 0, arms };
}

function summarize(matched: MatchedExperiment): ExperimentComparison {
  return { ...matched, arms: matched.arms.map((arm) => summarizeArm(arm.priceTier, arm.gate, arm.trials)) };
}

function requireDistinctTierModels({ arms }: MatchedExperiment): void {
  const modelOf = (tier: PriceTier): string | undefined =>
    arms.find((arm) => arm.priceTier === tier)?.trials[0]?.model.trim();
  const low = modelOf('low');
  if (low !== undefined && low === modelOf('reference')) {
    throw new Error('mismatched experiment: low and reference tiers must use different models');
  }
}

function matchFourArms(trials: readonly ExperimentTrial[]): MatchedExperiment {
  const matched = matchArms(trials);
  for (const [priceTier, gate] of armOrder) {
    if (!matched.arms.some((arm) => arm.priceTier === priceTier && arm.gate === gate)) {
      throw new Error(`mismatched experiment: missing arm ${priceTier}/${gate}`);
    }
  }
  requireDistinctTierModels(matched);
  return matched;
}

export function parseExperiment(input: unknown): Experiment {
  const experiment = decodeRows(input);
  matchFourArms(experiment.trials);
  return experiment;
}

export function summarizeExperiment(input: unknown): ExperimentComparison {
  const matched = matchArms(decodeRows(input).trials);
  requireDistinctTierModels(matched);
  return summarize(matched);
}

export function compareExperiment(input: unknown): ExperimentComparison {
  return summarize(matchFourArms(decodeRows(input).trials));
}
