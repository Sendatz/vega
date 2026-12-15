import type { LandingAction, WorkItem, WorkNext, WorkObservation } from '../types.js';
import { formatTrunkImpactError, nextAction, type NextContext } from './work.js';

export function holdMergeAction(next: WorkNext, error: unknown): WorkNext {
  if (next.actor !== 'lander') return next;
  return {
    id: next.id,
    title: next.title,
    stage: next.stage,
    ...(next.stageLabel === undefined ? {} : { stageLabel: next.stageLabel }),
    actor: 'none',
    action: `hold merge: trunk impact could not be computed (${formatTrunkImpactError(error)})`,
  };
}

export type ImpactOutcome = { readonly action: LandingAction } | { readonly error: unknown };

export function nextActionAfterImpact(
  item: WorkItem,
  seen: WorkObservation,
  context: NextContext,
  outcome: ImpactOutcome | undefined,
): WorkNext {
  if (outcome === undefined) return nextAction(item, seen, context);
  if ('action' in outcome) return nextAction(item, seen, { ...context, landingAction: outcome.action });
  const errorContext: NextContext = {
    ...context,
    impactError: outcome.error,
  };
  return nextAction(item, seen, errorContext);
}
