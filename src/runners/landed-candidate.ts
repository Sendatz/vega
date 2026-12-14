import { localCommit, withCandidate, type Candidate } from './candidate.js';

interface LandedCandidateInput {
  readonly repoRoot: string;
  readonly cacheRoot: string;
  readonly mergeCommitSha: string;
}

export async function withLandedCandidate<T>(
  input: LandedCandidateInput,
  use: (candidate: Candidate) => Promise<T>,
): Promise<T> {
  const { repoRoot, cacheRoot, mergeCommitSha } = input;
  if (await localCommit(repoRoot, mergeCommitSha) === undefined) {
    throw new Error(`Merge commit ${mergeCommitSha} is not present locally. Fetch it and run again.`);
  }
  const parent = await localCommit(repoRoot, mergeCommitSha, '^1');
  if (parent === undefined) throw new Error(`The first parent of ${mergeCommitSha} is not present locally.`);
  return withCandidate({
    repoRoot, cacheRoot, baseSha: parent, headSha: mergeCommitSha, trunkSha: parent, materialize: true,
  }, use);
}
