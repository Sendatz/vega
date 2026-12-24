import type { AgentTarget } from './core/agent-router.js';
import type { ActualModelSummary, ModelEconomicsSummary } from './core/routing-economics.js';

export function averageCostText({ averageCostUsd, costSampleCount, totalRuns }: ModelEconomicsSummary): string {
  if (averageCostUsd === null) return 'unknown';
  const average = averageCostUsd.toFixed(4);
  return costSampleCount === totalRuns ? average : `${average} (partial: ${costSampleCount}/${totalRuns} priced)`;
}

function modelCostText({ totalCostUsd, pricedCostUsd }: ActualModelSummary): string {
  if (totalCostUsd !== null) return totalCostUsd.toFixed(4);
  return pricedCostUsd === null ? 'unknown' : `unknown (partial: ${pricedCostUsd.toFixed(4)} from priced runs)`;
}

export function costAdvantageNote(
  targets: readonly AgentTarget[], economics: readonly ModelEconomicsSummary[],
): string {
  const coverage = targets.map(({ id }) => {
    const summary = economics.find(({ targetId }) => targetId === id);
    return { id, priced: summary?.costSampleCount ?? 0, total: summary?.totalRuns ?? 0 };
  });
  if (coverage.every(({ priced, total }) => total > 0 && priced === total)) return '';
  const counts = coverage.map(({ id, priced, total }) => `${id} ${priced}/${total}`).join(', ');
  return `; no proven cost advantage (priced runs: ${counts})`;
}

export function actualModelLines(models: readonly ActualModelSummary[]): readonly string[] {
  return models.length === 0 ? [] : [
    'model\truns\tpassed\tpriced\tcost (USD)',
    ...models.map((summary) => [summary.model ?? 'not specified', summary.totalRuns, summary.passedRuns,
      `${summary.pricedRuns}/${summary.totalRuns}`, modelCostText(summary)].join('\t')),
  ];
}
