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
