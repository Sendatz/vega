import type { WorkNext } from '../types.js';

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
