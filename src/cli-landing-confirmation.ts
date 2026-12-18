import type { checkReviewedCandidate } from './cli-features.js';
import { matchesMergeGroup } from './runners/candidate.js';
import type { CandidateConfirmation } from './core/landing.js';

type CandidateRead = Pick<Awaited<ReturnType<typeof checkReviewedCandidate>>,
  'valid' | 'eligible' | 'risk' | 'candidateTreeSha' | 'confirmationDigest'>;

type CandidateSnapshot = {
  readonly valid: boolean;
  readonly eligible: boolean;
  readonly tier: string;
  readonly decision: string;
  readonly candidateTreeSha: string;
  readonly confirmationDigest: string;
};

type LandingConfirmationInput = {
  readonly repoRoot: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly trunkSha: string;
  readonly mergeQueue: boolean;
  readonly env: NodeJS.ProcessEnv;
  readonly readCandidate: () => Promise<CandidateRead>;
};

const preparationError = 'Reviewed candidate confirmation could not be prepared.';

function validFullOid(value: string, width?: number): boolean {
  return (width === undefined || value.length === width) && (value.length === 40 || value.length === 64)
    && /^[0-9a-f]+$/.test(value) && !/^0+$/.test(value);
}

function snapshotCandidate(value: CandidateRead): CandidateSnapshot {
  return {
    valid: value.valid === true,
    eligible: value.eligible === true,
    tier: value.risk.tier,
    decision: value.risk.decision,
    candidateTreeSha: value.candidateTreeSha,
    confirmationDigest: value.confirmationDigest,
  };
}

function acceptedCandidate(candidate: CandidateSnapshot, width: number): boolean {
  return candidate.valid && candidate.eligible && candidate.tier === 'low' && candidate.decision === 'auto-merge'
    && validFullOid(candidate.candidateTreeSha, width)
    && /^[0-9a-f]{64}$/.test(candidate.confirmationDigest) && !/^0+$/.test(candidate.confirmationDigest);
}

export async function prepareLandingConfirmation({
  repoRoot, prNumber, headSha, trunkSha, mergeQueue, env, readCandidate,
}: LandingConfirmationInput): Promise<CandidateConfirmation> {
  const pinned = { repoRoot, prNumber, headSha, trunkSha, mergeQueue };
  const groupSha = env.SVEGA_MERGE_GROUP_SHA;
  const groupBaseSha = env.SVEGA_MERGE_GROUP_BASE_SHA;
  const width = headSha.length;
  let initial: CandidateSnapshot;
  try {
    initial = snapshotCandidate(await readCandidate());
  } catch {
    throw new Error(preparationError);
  }
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0 || !validFullOid(headSha)
    || !validFullOid(trunkSha, width) || typeof mergeQueue !== 'boolean' || typeof repoRoot !== 'string' || repoRoot.length === 0) {
    throw new Error(preparationError);
  }

  const read = async (): Promise<CandidateSnapshot> => snapshotCandidate(await readCandidate());
  const verifyQueue = async (candidateTreeSha: string, selectedGroupSha: string | undefined = groupSha,
    selectedGroupBaseSha: string | undefined = groupBaseSha): Promise<boolean> => !mergeQueue || matchesMergeGroup({
    repoRoot, groupSha: selectedGroupSha, groupBaseSha: selectedGroupBaseSha, trunkSha, candidateTreeSha,
  });

  try {
    if (!acceptedCandidate(initial, width) || !(await verifyQueue(initial.candidateTreeSha))) throw new Error(preparationError);
  } catch {
    throw new Error(preparationError);
  }

  const digest = initial.confirmationDigest;
  const candidateTreeSha = initial.candidateTreeSha;
  return async (target) => {
    if (target.prNumber !== pinned.prNumber || target.headSha !== pinned.headSha
      || target.trunkSha !== pinned.trunkSha || target.mergeQueue !== pinned.mergeQueue) return false;
    const liveGroupSha = env.SVEGA_MERGE_GROUP_SHA;
    const liveGroupBaseSha = env.SVEGA_MERGE_GROUP_BASE_SHA;
    try {
      const current = await read();
      const queueMatches = await verifyQueue(current.candidateTreeSha, liveGroupSha, liveGroupBaseSha);
      return acceptedCandidate(current, width) && current.confirmationDigest === digest
        && current.candidateTreeSha === candidateTreeSha && queueMatches
        && (!mergeQueue || (liveGroupSha === groupSha && liveGroupBaseSha === groupBaseSha));
    } catch {
      return false;
    }
  };
}
