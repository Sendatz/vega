import { selectReadyWorkForSlots, type LedgerWork, type ReadyCandidate, type ReadyDecision } from './ready-work.js';
import { freeStageSlots, pickStageStarts, type StageCandidate, type StageDecision, type StageOccupant, type StageSlots, type WorkStageSlot } from './stage-capacity.js';

export interface RankedReady extends ReadyCandidate {
  readonly priority: number;
  readonly queuedAt: number;
}

export interface RoundLedger extends LedgerWork {
  readonly stage: WorkStageSlot;
}

export interface RoundInput {
  readonly capacity: StageSlots;
  readonly candidates: readonly RankedReady[];
  readonly ledger: readonly RoundLedger[];
  readonly queued: readonly StageCandidate[];
  readonly workerLimit?: number;
}

export interface WorkRoundPlan {
  readonly free: StageSlots;
  readonly ready: readonly ReadyDecision[];
  readonly stages: readonly StageDecision[];
  readonly first: { readonly id: string; readonly stage: WorkStageSlot } | null;
}

const stages: readonly WorkStageSlot[] = ['design', 'implement', 'full-check', 'review', 'land'];
const states: readonly RoundLedger['state'][] = ['running', 'waiting-pr', 'held', 'done'];

function isStage(value: unknown): value is WorkStageSlot {
  return stages.includes(value as WorkStageSlot);
}

function compareRank(left: Pick<StageCandidate, 'priority' | 'queuedAt' | 'id'>, right: Pick<StageCandidate, 'priority' | 'queuedAt' | 'id'>): number {
  if (left.priority !== right.priority) return left.priority - right.priority;
  if (left.queuedAt !== right.queuedAt) return left.queuedAt - right.queuedAt;
  if (left.id < right.id) return -1;
  if (left.id > right.id) return 1;
  return 0;
}

function validateId(id: unknown, kind: string): asserts id is string {
  if (typeof id !== 'string' || id.trim() === '') throw new Error(`Round ${kind} id must be a non-empty string`);
}

function validateUniqueIds(rows: readonly { readonly id: string }[], kind: string): void {
  const seen = new Set<string>();
  for (const row of rows) {
    validateId(row.id, kind);
    if (seen.has(row.id)) throw new Error(`Round contains duplicate ${kind} id ${row.id}`);
    seen.add(row.id);
  }
}

function validateRank(priority: number, queuedAt: number): void {
  if (!Number.isSafeInteger(priority) || priority < 0) throw new Error('Round priority must be a non-negative safe integer');
  if (!Number.isSafeInteger(queuedAt) || queuedAt < 0) throw new Error('Round queuedAt must be a non-negative safe integer');
}

function validateCapacity(capacity: StageSlots): void {
  if (typeof capacity !== 'object' || capacity === null) throw new Error('Round capacity must contain non-negative safe integers');
  for (const stage of stages) {
    const value: unknown = capacity[stage];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      throw new Error(`Round capacity for ${stage} must be a non-negative safe integer`);
    }
  }
}

function validateInput(input: RoundInput): number | undefined {
  let workerLimit: number | undefined;
  if ('workerLimit' in input) {
    const value: unknown = input.workerLimit;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      throw new Error('Round workerLimit must be a non-negative safe integer');
    }
    workerLimit = value;
  }
  validateCapacity(input.capacity);
  validateUniqueIds(input.candidates, 'candidate');
  validateUniqueIds(input.ledger, 'ledger');
  validateUniqueIds(input.queued, 'queued');
  for (const candidate of input.candidates) validateRank(candidate.priority, candidate.queuedAt);
  for (const entry of input.ledger) {
    if (!isStage(entry.stage)) throw new Error(`Round ledger ${entry.id} has an unknown stage`);
    if (!states.includes(entry.state)) throw new Error(`Round ledger ${entry.id} has an unknown state`);
  }
  for (const candidate of input.queued) {
    if (!isStage(candidate.stage)) throw new Error(`Round queued work ${candidate.id} has an unknown stage`);
    validateRank(candidate.priority, candidate.queuedAt);
    const entry = input.ledger.find((row) => row.id === candidate.id);
    if (!entry || entry.state !== 'waiting-pr') throw new Error(`Round queued work ${candidate.id} must reference waiting-pr ledger work`);
    if (entry.stage !== candidate.stage) throw new Error(`Round queued work ${candidate.id} must match its ledger stage`);
    if (candidate.stage === 'implement') throw new Error(`Round queued work ${candidate.id} cannot queue implementation`);
  }
  return workerLimit;
}

function firstAdmission(ready: readonly ReadyDecision[], candidates: readonly RankedReady[], stageDecisions: readonly StageDecision[], queued: readonly StageCandidate[]): WorkRoundPlan['first'] {
  const readyDecision = ready.find((decision) => decision.reason === 'ready');
  const readyCandidate = candidates.find((candidate) => candidate.id === readyDecision?.id);
  const stageDecision = stageDecisions.find((decision) => decision.decision === 'start');
  const stageCandidate = queued.find((candidate) => candidate.id === stageDecision?.id);
  if (readyCandidate && (!stageCandidate || compareRank(readyCandidate, stageCandidate) <= 0)) {
    return { id: readyCandidate.id, stage: 'implement' };
  }
  if (stageCandidate) return { id: stageCandidate.id, stage: stageCandidate.stage };
  return null;
}

function queuedScopeCandidate(candidate: StageCandidate, ledger: readonly RoundLedger[]): ReadyCandidate & { readonly state: 'running' } {
  const entry = ledger.find((row) => row.id === candidate.id);
  if (!entry) throw new Error(`Round queued work ${candidate.id} has no ledger entry`);
  return {
    id: candidate.id,
    state: 'running',
    dependsOn: [],
    ownedPaths: entry.ownedPaths,
    approved: true,
    ...(entry.features === undefined ? {} : { features: entry.features }),
    ...(entry.resources === undefined ? {} : { resources: entry.resources }),
  };
}

function admitQueuedWork(
  free: StageSlots,
  queued: readonly StageCandidate[],
  ledger: readonly RoundLedger[],
): readonly StageDecision[] {
  const queuedIds = new Set(queued.map(({ id }) => id));
  const scopeLedger: LedgerWork[] = ledger.filter((entry) => entry.state !== 'done' && !queuedIds.has(entry.id));
  const remaining: Record<WorkStageSlot, number> = { ...free };
  const decisions: StageDecision[] = [];
  for (const candidate of queued) {
    const capacityDecision = pickStageStarts(remaining, [candidate])[0];
    if (capacityDecision?.decision !== 'start') {
      decisions.push({ id: candidate.id, stage: candidate.stage, decision: 'wait' });
      continue;
    }
    const projected = queuedScopeCandidate(candidate, ledger);
    const scopeDecision = selectReadyWorkForSlots([projected], scopeLedger, 1)[0];
    if (scopeDecision?.reason !== 'ready') {
      decisions.push({ id: candidate.id, stage: candidate.stage, decision: 'wait' });
      continue;
    }
    remaining[candidate.stage] -= 1;
    scopeLedger.push(projected);
    decisions.push({ id: candidate.id, stage: candidate.stage, decision: 'start' });
  }
  return decisions;
}

function sharedSlots(workerLimit: number | undefined, ledger: readonly RoundLedger[], free: StageSlots): { readonly free: StageSlots; readonly remaining: number } | undefined {
  if (workerLimit === undefined) return undefined;
  const running = ledger.filter((entry) =>
    entry.state === 'running' && (entry.stage === 'implement' || entry.stage === 'review'),
  ).length;
  const remaining = Math.max(0, workerLimit - running);
  return {
    free: {
      ...free,
      implement: Math.min(free.implement, remaining),
      review: Math.min(free.review, remaining),
    },
    remaining,
  };
}

function sharedAdmissionCounts(
  candidates: readonly RankedReady[],
  ready: readonly ReadyDecision[],
  queued: readonly StageCandidate[],
  stageDecisions: readonly StageDecision[],
  remaining: number,
): { readonly implement: number; readonly review: number } {
  const offers: StageCandidate[] = [
    ...ready.flatMap((decision) => {
      if (decision.reason !== 'ready') return [];
      const candidate = candidates.find((entry) => entry.id === decision.id);
      return candidate ? [{ id: candidate.id, stage: 'implement' as const, priority: candidate.priority, queuedAt: candidate.queuedAt }] : [];
    }),
    ...stageDecisions.flatMap((decision) => {
      if (decision.stage !== 'review' || decision.decision !== 'start') return [];
      const candidate = queued.find((entry) => entry.id === decision.id);
      return candidate ? [{ id: candidate.id, stage: candidate.stage, priority: candidate.priority, queuedAt: candidate.queuedAt }] : [];
    }),
  ].sort(compareRank);
  const selected = offers.slice(0, remaining);
  return {
    implement: selected.filter(({ stage }) => stage === 'implement').length,
    review: selected.filter(({ stage }) => stage === 'review').length,
  };
}

export function planWorkRound(input: RoundInput): WorkRoundPlan {
  const workerLimit = validateInput(input);
  const occupants: readonly StageOccupant[] = input.ledger
    .filter((entry): entry is RoundLedger & { readonly state: 'running' | 'waiting-pr' } =>
      entry.state === 'running' || entry.state === 'waiting-pr')
    .map(({ id, state, stage }) => ({ id, state, stage }));
  const stageFree = freeStageSlots(input.capacity, occupants);
  const shared = sharedSlots(workerLimit, input.ledger, stageFree);
  const free = shared?.free ?? stageFree;
  const candidates = [...input.candidates].sort(compareRank);
  const queued = [...input.queued].sort(compareRank);
  const initialReady = selectReadyWorkForSlots(candidates, input.ledger, free.implement);
  const initialStages = admitQueuedWork(free, queued, input.ledger);
  const counts = shared ? sharedAdmissionCounts(candidates, initialReady, queued, initialStages, shared.remaining) : undefined;
  const ready = counts
    ? selectReadyWorkForSlots(candidates, input.ledger, Math.min(free.implement, counts.implement))
    : initialReady;
  const stageDecisions = counts
    ? admitQueuedWork({ ...free, review: Math.min(free.review, counts.review) }, queued, input.ledger)
    : initialStages;
  return {
    free,
    ready,
    stages: stageDecisions,
    first: firstAdmission(ready, candidates, stageDecisions, queued),
  };
}
