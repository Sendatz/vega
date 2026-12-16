import type { CandidatePlan } from '../core/candidate-plan.js';
import type { Candidate } from './candidate.js';
import { evaluateCandidate, type VerifiedCandidateOptions, type VerifiedCandidateResult } from './candidate-evaluation.js';
import { observeCandidate } from './candidate-observation.js';
import { publishCandidateReceipt, reloadCandidateReceipt, type CandidateReceiptInput } from './candidate-receipt.js';
import { runFeatureBaseline, runFeatureDrivers } from './feature-driver.js';
import { InvalidStoredEvidence, openReceiptDirectory, receiptDirectory } from './receipt-files.js';

export type { VerifiedCandidateOptions, VerifiedCandidateResult } from './candidate-evaluation.js';

function receiptInput(candidate: Candidate, plan: CandidatePlan, options: VerifiedCandidateOptions): CandidateReceiptInput {
  const { headSha, baseSha, trunkSha, candidateTreeSha } = candidate;
  const { policyDigest, ownerId, verifierId, signingKey } = options;
  return {
    headSha, baseSha, trunkSha, candidateTreeSha, policyDigest, ownerId, verifierId,
    required: plan.features.map(({ requirement }) => requirement),
    ...(signingKey === undefined ? {} : { signingKey }),
  };
}

export async function issueVerifiedCandidate(options: VerifiedCandidateOptions): Promise<VerifiedCandidateResult> {
  return evaluateCandidate({ ...options, materialize: true }, async (candidate, plan) => {
    const store = await openReceiptDirectory(options);
    const observation = await observeCandidate(candidate, plan.features, options.cacheRoot, runFeatureDrivers, runFeatureBaseline);
    if ('reasons' in observation) return observation;
    return publishCandidateReceipt(store, receiptInput(candidate, plan, options), observation.records);
  });
}

export async function checkVerifiedCandidate(
  options: VerifiedCandidateOptions,
  errorMode: 'report' | 'throw' = 'report',
): Promise<VerifiedCandidateResult> {
  const { materialize: _materialize, ...metadata } = options;
  return evaluateCandidate(metadata, async (candidate, plan) => {
    try {
      const directory = await receiptDirectory(options);
      return await reloadCandidateReceipt(directory, receiptInput(candidate, plan, options));
    } catch (error) {
      if (errorMode === 'throw' && error instanceof InvalidStoredEvidence) return { reasons: [error.message] };
      throw error;
    }
  }, errorMode);
}
