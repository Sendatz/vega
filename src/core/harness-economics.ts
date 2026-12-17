import { isAgentHarness, type AgentHarness } from './agent-router.js';
import {
  latestPerRun,
  summarizeActualModels,
  type ActualModelSummary,
  type ModelRunSample,
} from './routing-economics.js';
import { classifyTaskModel } from './task-model.js';

function declaredIdentity({ model, harness, ...run }: ModelRunSample): ModelRunSample {
  if (classifyTaskModel(model).kind !== 'specified' || model === undefined) return run;
  return { ...run, model, ...(isAgentHarness(harness) ? { harness } : {}) };
}

function compareHarness(a: AgentHarness | null, b: AgentHarness | null): number {
  if (a === b) return 0;
  if (a === null || b === null) return a === null ? 1 : -1;
  return a < b ? -1 : 1;
}

export function summarizeHarnessModels(
  samples: readonly ModelRunSample[],
): readonly (ActualModelSummary & { readonly harness: AgentHarness | null })[] {
  const runs = latestPerRun(samples).map(declaredIdentity);
  const harnesses = [...new Set(runs.map((run) => run.harness ?? null))].sort(compareHarness);
  return harnesses.flatMap((harness) =>
    summarizeActualModels(runs.filter((run) => (run.harness ?? null) === harness))
      .map((summary) => ({ harness, ...summary })));
}
