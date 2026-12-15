import type { VerdictRecord, WorkStore } from './types.js';
import { candidateVerdict } from './core/candidate-verdict.js';
import { assertExpectedSource } from './cli-feature-source.js';
import { assertReviewedVerifier, verifierCredentials } from './cli-feature-reviewer.js';
import { testedTreeChanged } from './runners/feature-tree-state.js';

export interface FeatureReviewInput {
  readonly repoRoot: string;
  readonly env: NodeJS.ProcessEnv;
  readonly prNumber: number;
  readonly caller: string;
  readonly headSha: string;
  readonly records: readonly VerdictRecord[];
  readonly items: WorkStore['items'];
}

export async function currentFeatureReview(input: FeatureReviewInput): Promise<{
  readonly record: VerdictRecord;
  readonly bug: boolean;
  readonly rebasedCount: number;
}> {
  if (typeof input.caller !== 'string' || input.caller.length === 0) {
    throw new Error('A reviewer caller is required.');
  }
  if (await testedTreeChanged(input.repoRoot, input.headSha)) {
    throw new Error('The repository root must be a clean checkout at the expected head.');
  }

  const record = candidateVerdict(input.records, input.items, input.prNumber, input.headSha);
  if (record === undefined) throw new Error('No unambiguous current review candidate exists.');
  if (record.decision === 'fail') throw new Error('The selected review candidate records a refusal.');
  assertExpectedSource(input.env, input.prNumber, input.headSha, record.headSha);

  const credentials = verifierCredentials(input.env);
  assertReviewedVerifier(credentials, record, input.caller);

  let bug = false;
  let rebasedCount = 0;
  for (const item of input.items) {
    if (item.pr !== input.prNumber) continue;
    if (!Number.isSafeInteger(item.rebases) || item.rebases < 0) {
      throw new Error('A same-PR item has an invalid rebase count.');
    }
    if (item.kind === 'bug') bug = true;
    rebasedCount = Math.max(rebasedCount, item.rebases);
  }

  return { record, bug, rebasedCount };
}
