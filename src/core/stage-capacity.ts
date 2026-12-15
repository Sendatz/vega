export type WorkStageSlot = 'design' | 'implement' | 'full-check' | 'review' | 'land';

export type StageSlots = Readonly<Record<WorkStageSlot, number>>;

export interface StageOccupant {
  readonly id: string;
  readonly stage: WorkStageSlot;
  readonly state: 'running' | 'waiting-pr';
}

function freeFor(capacity: StageSlots, occupants: readonly StageOccupant[], stage: WorkStageSlot): number {
  const used = occupants.filter((occupant) => occupant.stage === stage && occupant.state === 'running').length;
  return Math.max(0, capacity[stage] - used);
}

export function freeStageSlots(capacity: StageSlots, occupants: readonly StageOccupant[]): StageSlots {
  return {
    design: freeFor(capacity, occupants, 'design'),
    implement: freeFor(capacity, occupants, 'implement'),
    'full-check': freeFor(capacity, occupants, 'full-check'),
    review: freeFor(capacity, occupants, 'review'),
    land: freeFor(capacity, occupants, 'land'),
  };
}

export interface StageCandidate {
  readonly id: string;
  readonly stage: WorkStageSlot;
  readonly priority: number;
  readonly queuedAt: number;
}

export interface StageDecision {
  readonly id: string;
  readonly stage: WorkStageSlot;
  readonly decision: 'start' | 'wait';
}

function ranksAhead(other: StageCandidate, otherIndex: number, candidate: StageCandidate, index: number): boolean {
  if (other.priority !== candidate.priority) return other.priority < candidate.priority;
  if (other.queuedAt !== candidate.queuedAt) return other.queuedAt < candidate.queuedAt;
  return otherIndex < index;
}

export function pickStageStarts(free: StageSlots, candidates: readonly StageCandidate[]): readonly StageDecision[] {
  return candidates.map((candidate, index) => {
    const ahead = candidates.filter(
      (other, otherIndex) => other.stage === candidate.stage && ranksAhead(other, otherIndex, candidate, index),
    ).length;
    return { id: candidate.id, stage: candidate.stage, decision: ahead < free[candidate.stage] ? 'start' : 'wait' };
  });
}
