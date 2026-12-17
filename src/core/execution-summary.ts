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

type Decimal = Readonly<{ coefficient: bigint; exponent: number }>;

function decimal(value: number): Decimal {
  const [mantissa = '', power = '0'] = String(value).split('e');
  const [whole = '', fraction = ''] = mantissa.split('.');
  return normalize(BigInt(whole + fraction), Number(power) - fraction.length);
}

function normalize(coefficient: bigint, exponent: number): Decimal {
  if (coefficient === 0n) return { coefficient, exponent: 0 };
  return coefficient % 10n === 0n ? normalize(coefficient / 10n, exponent + 1) : { coefficient, exponent };
}

function add(left: Decimal, right: Decimal): Decimal {
  const exponent = Math.min(left.exponent, right.exponent);
  const scaled = (term: Decimal): bigint => term.coefficient * 10n ** BigInt(term.exponent - exponent);
  return normalize(scaled(left) + scaled(right), exponent);
}

function usdTotal(amounts: readonly number[]): number | null {
  if (amounts.length === 0) return null;
  const sum = amounts.map(decimal).reduce(add);
  const total = Number(`${sum.coefficient}e${sum.exponent}`);
  if (!Number.isFinite(total)) throw new Error('Execution cost overflow');
  if (Number.isInteger(total) && !Number.isSafeInteger(total)) throw new Error('Execution cost exceeds safe integer precision');
  const reported = decimal(total);
  if (reported.coefficient !== sum.coefficient || reported.exponent !== sum.exponent) {
    throw new Error('Execution cost total cannot be represented exactly');
  }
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
