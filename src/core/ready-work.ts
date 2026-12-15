import { ownedPathsOverlap } from './task-wave-planner.js';

export interface ReadyCandidate {
  readonly id: string;
  readonly dependsOn: readonly string[];
  readonly ownedPaths: readonly string[];
  readonly features?: readonly string[];
  readonly resources?: readonly string[];
  readonly approved: boolean;
}

export interface LedgerWork {
  readonly id: string;
  readonly state: 'running' | 'waiting-pr' | 'held' | 'done';
  readonly ownedPaths: readonly string[];
  readonly features?: readonly string[];
  readonly resources?: readonly string[];
}

export type ReadyBlocker = 'registered' | 'unapproved' | 'unknown-dependency' | 'held-dependency' | 'open-dependency';

type DependencyState = LedgerWork['state'] | 'unregistered' | 'unknown';

export function readyBlocker(
  candidate: ReadyCandidate,
  ledger: readonly LedgerWork[],
  candidateIds: readonly string[],
): ReadyBlocker | undefined {
  if (ledger.some((entry) => entry.id === candidate.id)) return 'registered';
  if (!candidate.approved) return 'unapproved';
  const states = candidate.dependsOn.map((id): DependencyState => {
    const entry = ledger.find((work) => work.id === id);
    if (entry) return entry.state;
    return candidateIds.includes(id) ? 'unregistered' : 'unknown';
  });
  if (states.includes('unknown')) return 'unknown-dependency';
  if (states.includes('held')) return 'held-dependency';
  if (states.some((state) => state !== 'done')) return 'open-dependency';
  return undefined;
}

export interface ReadyDecision {
  readonly id: string;
  readonly reason: ReadyBlocker | 'duplicate' | 'path-busy' | 'feature-busy' | 'resource-busy' | 'no-slot' | 'ready';
}

function validateTokens(id: string, field: 'features' | 'resources', value: unknown): void {
  if (value === undefined) return;
  if (!Array.isArray(value) || !Array.from(value).every((token: unknown) => typeof token === 'string' && token.trim() !== '')) {
    throw new Error(`Ready work ${id} ${field} must be an array of nonblank strings`);
  }
}

function validateWork(candidates: readonly ReadyCandidate[], ledger: readonly LedgerWork[]): void {
  for (const candidate of candidates) {
    validateTokens(candidate.id, 'features', candidate.features);
    validateTokens(candidate.id, 'resources', candidate.resources);
  }
  for (const entry of ledger) {
    validateTokens(entry.id, 'features', entry.features);
    validateTokens(entry.id, 'resources', entry.resources);
  }
}

function validateInputs(candidates: readonly ReadyCandidate[], ledger: readonly LedgerWork[], capacity: number): void {
  if (!Number.isSafeInteger(capacity) || capacity < 0) throw new Error('Ready work capacity must be a non-negative safe integer');
  validateWork(candidates, ledger);
}

function selectReadyWorkWithSlots(
  candidates: readonly ReadyCandidate[],
  ledger: readonly LedgerWork[],
  freeSlots: number,
): readonly ReadyDecision[] {
  const candidateIds = candidates.map((candidate) => candidate.id);
  const seen = new Set<string>();
  const activeLedger = ledger.filter((entry) => entry.state !== 'done');
  const takenPaths: (readonly string[])[] = activeLedger.map((entry) => entry.ownedPaths);
  const takenFeatures = new Set(activeLedger.flatMap((entry) => entry.features ?? []));
  const takenResources = new Set(activeLedger.flatMap((entry) => entry.resources ?? []));
  let availableSlots = freeSlots;
  return candidates.map((candidate): ReadyDecision => {
    const duplicate = seen.has(candidate.id);
    seen.add(candidate.id);
    if (duplicate) return { id: candidate.id, reason: 'duplicate' };
    const blocker = readyBlocker(candidate, ledger, candidateIds);
    if (blocker) return { id: candidate.id, reason: blocker };
    if (takenPaths.some((paths) => ownedPathsOverlap(candidate.ownedPaths, paths))) return { id: candidate.id, reason: 'path-busy' };
    if ((candidate.features ?? []).some((feature) => takenFeatures.has(feature))) return { id: candidate.id, reason: 'feature-busy' };
    if ((candidate.resources ?? []).some((resource) => takenResources.has(resource))) return { id: candidate.id, reason: 'resource-busy' };
    if (availableSlots <= 0) return { id: candidate.id, reason: 'no-slot' };
    availableSlots -= 1;
    takenPaths.push(candidate.ownedPaths);
    for (const feature of candidate.features ?? []) takenFeatures.add(feature);
    for (const resource of candidate.resources ?? []) takenResources.add(resource);
    return { id: candidate.id, reason: 'ready' };
  });
}

export function selectReadyWorkForSlots(
  candidates: readonly ReadyCandidate[],
  ledger: readonly LedgerWork[],
  freeSlots: number,
): readonly ReadyDecision[] {
  if (!Number.isSafeInteger(freeSlots) || freeSlots < 0) throw new Error('Ready work capacity must be a non-negative safe integer');
  validateWork(candidates, ledger);
  return selectReadyWorkWithSlots(candidates, ledger, freeSlots);
}

export function selectReadyWork(
  candidates: readonly ReadyCandidate[],
  ledger: readonly LedgerWork[],
  capacity: number,
): readonly ReadyDecision[] {
  validateInputs(candidates, ledger, capacity);
  const freeSlots = capacity - ledger.filter((entry) => entry.state === 'running').length;
  return selectReadyWorkWithSlots(candidates, ledger, freeSlots);
}
