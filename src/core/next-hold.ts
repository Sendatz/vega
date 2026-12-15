import type { LandingAction, WorkItem, WorkNext, WorkObservation } from '../types.js';
import { nextAction, type NextContext } from './work.js';

export function holdMergeAction(next: WorkNext, error: unknown): WorkNext {
  if (next.actor !== 'lander') return next;
  const message = error instanceof Error ? error.message : String(error);
  const first = message.split('\n')[0] ?? '';
  const reason = first === '' ? 'unknown error' : first;
  return {
    id: next.id,
    title: next.title,
    stage: next.stage,
    ...(next.stageLabel === undefined ? {} : { stageLabel: next.stageLabel }),
    actor: 'none',
    action: `hold merge: trunk impact could not be computed (${reason})`,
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
  return holdMergeAction(nextAction(item, seen, context), outcome.error);
}
