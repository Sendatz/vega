import type { AgentTarget, CostTier } from './agent-router.js';

export interface ModelRunSample {
  readonly runId: string;
  readonly targetId: string;
  readonly passed: boolean;
  readonly timestamp: string;
  readonly costUsd?: number;
  readonly escalatedFromTargetId?: string;
}

export interface ModelEconomicsSummary {
  readonly targetId: string;
  readonly totalRuns: number;
  readonly passedRuns: number;
  readonly failedRuns: number;
  readonly passRate: number;
  readonly escalationCount: number;
  readonly totalCostUsd: number;
  readonly averageCostUsd: number;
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

function billableCost({ costUsd = 0 }: ModelRunSample): number {
  return Number.isFinite(costUsd) && costUsd >= 0 ? costUsd : 0;
}

function comparePrecedence(a: ModelRunSample, b: ModelRunSample): number {
  const aTime = parsedTime(a);
  const bTime = parsedTime(b);
  if (aTime !== bTime) return aTime > bTime ? -1 : 1;
  return compareFractions(b, a)
    || compareText(b.timestamp, a.timestamp)
    || compareText(a.targetId, b.targetId)
    || Number(a.passed) - Number(b.passed)
    || billableCost(b) - billableCost(a)
    || compareText(a.escalatedFromTargetId ?? '', b.escalatedFromTargetId ?? '');
}

function latestPerRun(samples: readonly ModelRunSample[]): ModelRunSample[] {
  const ordered = [...samples].sort((a, b) => compareText(a.runId, b.runId) || comparePrecedence(a, b));
  return ordered.filter((sample, index) => sample.runId !== ordered[index - 1]?.runId);
}

export function summarizeModelEconomics(samples: readonly ModelRunSample[]): readonly ModelEconomicsSummary[] {
  const runs = latestPerRun(samples);
  const targetIds = new Set(runs.flatMap(({ targetId, escalatedFromTargetId }) =>
    escalatedFromTargetId === undefined ? [targetId] : [targetId, escalatedFromTargetId]));
  return [...targetIds].sort(compareText).map((targetId) => {
    const own = runs.filter((run) => run.targetId === targetId);
    const totalRuns = own.length;
    const passedRuns = own.filter((run) => run.passed).length;
    const totalCostUsd = own.reduce((sum, run) => sum + billableCost(run), 0);
    return {
      targetId,
      totalRuns,
      passedRuns,
      failedRuns: totalRuns - passedRuns,
      passRate: totalRuns === 0 ? 0 : passedRuns / totalRuns,
      escalationCount: runs.filter((run) => run.escalatedFromTargetId === targetId).length,
      totalCostUsd,
      averageCostUsd: totalRuns === 0 ? 0 : totalCostUsd / totalRuns,
    };
  });
}

function compareTier(a: Candidate, b: Candidate): number {
  return tierRank[a.target.costTier ?? 'medium'] - tierRank[b.target.costTier ?? 'medium'];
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
    .sort((a, b) => compareTier(a, b) || a.economics.averageCostUsd - b.economics.averageCostUsd);
  if (qualified) return recommendation(qualified, 'lowest-cost-qualified');

  if (measured.length < candidates.length) {
    const [cheapest] = [...candidates].sort(compareTier);
    if (cheapest) return recommendation(cheapest, 'fallback-insufficient-samples');
  }

  const [strongest] = [...measured].sort((a, b) => b.economics.passRate - a.economics.passRate || compareTier(a, b));
  if (strongest) return recommendation(strongest, 'fallback-none-qualified');

  throw new Error('Cannot recommend a target from an empty target list');
}
