import { ownedPathsOverlap } from './task-wave-planner.js';

export interface ReadyCandidate {
  readonly id: string;
  readonly dependsOn: readonly string[];
  readonly ownedPaths: readonly string[];
  readonly approved: boolean;
}

export interface LedgerWork {
  readonly id: string;
  readonly state: 'running' | 'waiting-pr' | 'held' | 'done';
  readonly ownedPaths: readonly string[];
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
  readonly reason: ReadyBlocker | 'duplicate' | 'path-busy' | 'no-slot' | 'ready';
}

export function selectReadyWork(
  candidates: readonly ReadyCandidate[],
  ledger: readonly LedgerWork[],
  capacity: number,
): readonly ReadyDecision[] {
  const candidateIds = candidates.map((candidate) => candidate.id);
  const seen = new Set<string>();
  const taken: (readonly string[])[] = ledger.filter((entry) => entry.state !== 'done').map((entry) => entry.ownedPaths);
  let freeSlots = capacity - ledger.filter((entry) => entry.state === 'running').length;
  return candidates.map((candidate): ReadyDecision => {
    const duplicate = seen.has(candidate.id);
    seen.add(candidate.id);
    if (duplicate) return { id: candidate.id, reason: 'duplicate' };
    const blocker = readyBlocker(candidate, ledger, candidateIds);
    if (blocker) return { id: candidate.id, reason: blocker };
    if (taken.some((paths) => ownedPathsOverlap(candidate.ownedPaths, paths))) return { id: candidate.id, reason: 'path-busy' };
    if (freeSlots <= 0) return { id: candidate.id, reason: 'no-slot' };
    freeSlots -= 1;
    taken.push(candidate.ownedPaths);
    return { id: candidate.id, reason: 'ready' };
  });
}
