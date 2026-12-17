import type { ExecutionCost, ExecutionPhase } from './execution-cost.js';

const PHASE_ORDER: readonly ExecutionPhase[] = ['implementation', 'verification', 'review', 'ci'];

export type ExecutionCostSummary = Readonly<{
  phase: ExecutionPhase;
  executions: number;
  durationMs: number;
  measuredCount: number;
  measuredUsd: number | null;
  estimatedCount: number;
  estimatedUsd: number | null;
  missingCount: number;
  totalMeasuredUsd: number | null;
}>;

function usdTotal(amounts: readonly number[]): number | null {
  if (amounts.length === 0) return null;
  const total = amounts.toSorted((a, b) => a - b).reduce((sum, usd) => sum + usd, 0);
  if (!Number.isFinite(total)) throw new Error('Execution cost overflow');
  return total;
}

function durationTotal(rows: readonly ExecutionCost[]): number {
  const total = rows.reduce((sum, row) => sum + row.durationMs, 0);
  if (!Number.isSafeInteger(total)) throw new Error('Execution duration exceeds safe integer precision');
  return total;
}

function summarizePhase(phase: ExecutionPhase, rows: readonly ExecutionCost[]): ExecutionCostSummary {
  const measured = rows.flatMap(({ charge }) => (charge.kind === 'measured' ? [charge.usd] : []));
  const estimated = rows.flatMap(({ charge }) => (charge.kind === 'estimated' ? [charge.usd] : []));
  const measuredUsd = usdTotal(measured);
  return {
    phase,
    executions: rows.length,
    durationMs: durationTotal(rows),
    measuredCount: measured.length,
    measuredUsd,
    estimatedCount: estimated.length,
    estimatedUsd: usdTotal(estimated),
    missingCount: rows.length - measured.length - estimated.length,
    totalMeasuredUsd: measured.length === rows.length ? measuredUsd : null,
  };
}

export function summarizeExecutionCosts(rows: readonly ExecutionCost[]): readonly ExecutionCostSummary[] {
  return PHASE_ORDER.flatMap((phase) => {
    const represented = rows.filter((row) => row.phase === phase);
    return represented.length === 0 ? [] : [summarizePhase(phase, represented)];
  });
}
