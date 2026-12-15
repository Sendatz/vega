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
