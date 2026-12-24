import type { AgentHarness, AgentTarget, CostTier } from './agent-router.js';

export interface ModelRunSample {
  readonly runId: string;
  readonly targetId: string;
  readonly model?: string;
  readonly harness?: AgentHarness;
  readonly passed: boolean;
  readonly timestamp: string;
  readonly costUsd?: number;
  readonly escalatedFromTargetId?: string;
  readonly jobId?: string;
  readonly attempt?: number;
}

export interface ModelEconomicsSummary {
  readonly targetId: string;
  readonly totalRuns: number;
  readonly passedRuns: number;
  readonly failedRuns: number;
  readonly passRate: number;
  readonly escalationCount: number;
  readonly costSampleCount: number;
  readonly totalCostUsd: number | null;
  readonly averageCostUsd: number | null;
}

export interface ActualModelSummary {
  readonly model: string | null;
  readonly totalRuns: number;
  readonly passedRuns: number;
  readonly failedRuns: number;
  readonly pricedRuns: number;
  readonly unpricedRuns: number;
  readonly pricedCostUsd: number | null;
  readonly totalCostUsd: number | null;
}

export interface TargetRecommendation {
  readonly target: AgentTarget;
  readonly reason: 'lowest-cost-qualified' | 'fallback-insufficient-samples' | 'fallback-none-qualified';
  readonly economics?: ModelEconomicsSummary;
}

interface Candidate {
  readonly target: AgentTarget;
  readonly economics: ModelEconomicsSummary | undefined;
}

interface MeasuredCandidate extends Candidate {
  readonly economics: ModelEconomicsSummary;
}

const tierRank: Readonly<Record<CostTier, number>> = { low: 0, medium: 1, high: 2 };

function compareText(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function parsedTime({ timestamp }: ModelRunSample): number {
  const time = Date.parse(timestamp);
  return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time;
}

function fractionDigits({ timestamp }: ModelRunSample): string {
  return /T[\d:]+\.(\d+)/i.exec(timestamp)?.[1] ?? '';
}

function compareFractions(a: ModelRunSample, b: ModelRunSample): number {
  const fracA = fractionDigits(a);
  const fracB = fractionDigits(b);
  const width = Math.max(fracA.length, fracB.length);
  return compareText(fracA.padEnd(width, '0'), fracB.padEnd(width, '0'));
}

function measuredCost({ costUsd }: ModelRunSample): number | undefined {
  return costUsd !== undefined && Number.isFinite(costUsd) && costUsd >= 0 ? costUsd : undefined;
}

function comparePrecedence(a: ModelRunSample, b: ModelRunSample): number {
  const aTime = parsedTime(a);
  const bTime = parsedTime(b);
  if (aTime !== bTime) return aTime > bTime ? -1 : 1;
  return compareFractions(b, a)
    || compareText(b.timestamp, a.timestamp)
    || compareText(a.targetId, b.targetId)
    || Number(a.passed) - Number(b.passed)
    || (measuredCost(b) ?? -1) - (measuredCost(a) ?? -1)
    || compareText(a.escalatedFromTargetId ?? '', b.escalatedFromTargetId ?? '');
}

function runIdentity({ runId, jobId, attempt }: ModelRunSample): string {
  return JSON.stringify([runId, jobId ?? '', attempt ?? 0]);
}

export function latestPerRun(samples: readonly ModelRunSample[]): ModelRunSample[] {
  const ordered = samples
    .map((sample) => ({ identity: runIdentity(sample), sample }))
    .sort((a, b) => compareText(a.identity, b.identity) || comparePrecedence(a.sample, b.sample));
  const rowsByIdentity = new Map<string, ModelRunSample[]>();
  for (const { identity, sample } of ordered) {
    const rows = rowsByIdentity.get(identity);
    if (rows) rows.push(sample);
    else rowsByIdentity.set(identity, [sample]);
  }
  return [...rowsByIdentity.values()].flatMap(([winner, ...rest]) => winner ? [withAgreedIdentity(winner, rest)] : []);
}

function withAgreedIdentity(winner: ModelRunSample, rest: readonly ModelRunSample[]): ModelRunSample {
  const named = [winner, ...rest.filter((row) => comparePrecedence(winner, row) === 0)]
    .filter((row) => actualModel(row) !== null);
  const [model, ...otherModels] = new Set(named.map((row) => row.model));
  if (model === undefined) return winner;
  const [harness, ...otherHarnesses] = new Set(named.map((row) => row.harness).filter((name) => name !== undefined));
  const { model: _winnerModel, harness: _winnerHarness, ...unnamed } = winner;
  if (otherModels.length > 0) return unnamed;
  return { ...unnamed, model, ...(harness === undefined || otherHarnesses.length > 0 ? {} : { harness }) };
}

export function summarizeModelEconomics(samples: readonly ModelRunSample[]): readonly ModelEconomicsSummary[] {
  const runs = latestPerRun(samples);
  const targetIds = new Set(runs.flatMap(({ targetId, escalatedFromTargetId }) =>
    escalatedFromTargetId === undefined ? [targetId] : [targetId, escalatedFromTargetId]));
  return [...targetIds].sort(compareText).map((targetId) => {
    const own = runs.filter((run) => run.targetId === targetId);
    const totalRuns = own.length;
    const passedRuns = own.filter((run) => run.passed).length;
    const costs = own.map(measuredCost).filter((cost) => cost !== undefined);
    const costSampleCount = costs.length;
    const pricedCostUsd = costs.reduce((sum, cost) => sum + cost, 0);
    return {
      targetId,
      totalRuns,
      passedRuns,
      failedRuns: totalRuns - passedRuns,
      passRate: totalRuns === 0 ? 0 : passedRuns / totalRuns,
      escalationCount: runs.filter((run) => run.escalatedFromTargetId === targetId).length,
      costSampleCount,
      totalCostUsd: costSampleCount > 0 && costSampleCount === totalRuns ? pricedCostUsd : null,
      averageCostUsd: costSampleCount === 0 ? null : pricedCostUsd / costSampleCount,
    };
  });
}

function actualModel({ model }: ModelRunSample): string | null {
  return model?.trim() ? model : null;
}

function compareModel(a: string | null, b: string | null): number {
  if (a === null || b === null) return Number(a === null) - Number(b === null);
  return compareText(a, b);
}

export function summarizeActualModels(samples: readonly ModelRunSample[]): readonly ActualModelSummary[] {
  const runs = latestPerRun(samples);
  return [...new Set(runs.map(actualModel))].sort(compareModel).map((model) => {
    const own = runs.filter((run) => actualModel(run) === model);
    const passedRuns = own.filter((run) => run.passed).length;
    const costs = own.map(measuredCost).filter((cost) => cost !== undefined);
    const pricedCostUsd = costs.length === 0 ? null : costs.reduce((sum, cost) => sum + cost, 0);
    return {
      model,
      totalRuns: own.length,
      passedRuns,
      failedRuns: own.length - passedRuns,
      pricedRuns: costs.length,
      unpricedRuns: own.length - costs.length,
      pricedCostUsd,
      totalCostUsd: costs.length === own.length ? pricedCostUsd : null,
    };
  });
}

function compareTier(a: Candidate, b: Candidate): number {
  return tierRank[a.target.costTier ?? 'medium'] - tierRank[b.target.costTier ?? 'medium'];
}

function completeAverageCost(economics: ModelEconomicsSummary | undefined): number | undefined {
  return economics && economics.costSampleCount === economics.totalRuns
    ? economics.averageCostUsd ?? undefined : undefined;
}

function compareCost(a: MeasuredCandidate, b: MeasuredCandidate): number {
  const aCost = completeAverageCost(a.economics);
  const bCost = completeAverageCost(b.economics);
  const aPriced = aCost !== undefined;
  const bPriced = bCost !== undefined;
  if (aPriced && bPriced) return aCost - bCost;
  if (aPriced !== bPriced) return aPriced ? -1 : 1;
  return b.economics.passRate - a.economics.passRate || compareText(a.target.id, b.target.id);
}

function compareMeasuredCost(a: Candidate, b: Candidate): number {
  const aCost = completeAverageCost(a.economics);
  const bCost = completeAverageCost(b.economics);
  if (aCost !== undefined && bCost !== undefined && aCost !== bCost) return aCost - bCost;
  if ((aCost === undefined) !== (bCost === undefined)) return aCost === undefined ? 1 : -1;
  return compareText(a.target.id, b.target.id);
}

function recommendation(
  { target, economics }: Candidate,
  reason: TargetRecommendation['reason'],
): TargetRecommendation {
  return { target, reason, ...(economics ? { economics } : {}) };
}

export function recommendTargetForTask(input: {
  readonly targets: readonly AgentTarget[];
  readonly economics: readonly ModelEconomicsSummary[];
  readonly minPassRate?: number;
  readonly minSamples?: number;
}): TargetRecommendation {
  const { targets, economics, minPassRate = 0.8, minSamples = 3 } = input;
  const summaries = new Map(economics.map((summary) => [summary.targetId, summary]));
  const candidates: Candidate[] = targets.map((target) => ({ target, economics: summaries.get(target.id) }));
  const measured = candidates.filter((candidate): candidate is MeasuredCandidate =>
    candidate.economics !== undefined && candidate.economics.totalRuns >= minSamples);

  const [qualified] = measured
    .filter((candidate) => candidate.economics.passRate >= minPassRate)
    .sort((a, b) => compareTier(a, b) || compareCost(a, b));
  if (qualified) return recommendation(qualified, 'lowest-cost-qualified');

  if (measured.length < candidates.length) {
    const [cheapest] = [...candidates].sort((a, b) => compareTier(a, b) || compareMeasuredCost(a, b));
    if (cheapest) return recommendation(cheapest, 'fallback-insufficient-samples');
  }

  const [strongest] = [...measured].sort((a, b) =>
    b.economics.passRate - a.economics.passRate || compareTier(a, b) || compareMeasuredCost(a, b));
  if (strongest) return recommendation(strongest, 'fallback-none-qualified');

  throw new Error('Cannot recommend a target from an empty target list');
}
