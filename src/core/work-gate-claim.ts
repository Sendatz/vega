import type { VerdictRecord, WorkItem, WorkEvent, WorkObservation } from '../types.js';
import { reviewScopeKeys, verdictPrKey } from './verdict-ledger.js';

type ReviewedItem = Extract<WorkItem, { readonly stage: 'review-passed' }>;

export function carriedReviewForGate(item: WorkItem, seen: WorkObservation | undefined): ReviewedItem | undefined {
  if (item.stage !== 'review-passed' || item.landingPending !== undefined) return undefined;
  const headSha = seen?.branchHeadSha;
  if (headSha !== item.verdict.headSha || headSha === item.gate.headSha) return undefined;
  return seen?.verdictValid?.valid === true && seen.verdictValid.carriedByPatchId ? item : undefined;
}

export function reopenCarriedReviewForGate(
  item: ReviewedItem, records: readonly VerdictRecord[], headSha: string, now: string,
): WorkItem {
  const { gate, verdict, ...withoutApproval } = item;
  const keys = reviewScopeKeys(verdict.prRef, { taskId: item.id, ...(item.pr === undefined ? {} : { linkedPr: item.pr }) });
  const approvals = records.filter((record) => record.decision !== 'fail' && record.retired === undefined
    && record.patchId === verdict.patchId && keys.has(verdictPrKey(record.prRef)));
  const authorized = verdict.headSha === headSha && approvals.some((record) => record.prRef === verdict.prRef
    && record.recordedAt === verdict.recordedAt && record.headSha === gate.headSha && record.baseSha === gate.baseSha);
  if (!authorized) throw new Error(`Cannot start new checks on ${item.id}: its head or recorded review changed.`);
  const event: WorkEvent = {
    at: now, from: 'review-passed', to: 'in-progress', cause: 'gate', note: 'carried review withdrawn; new gate started',
    retiredReviews: approvals.map((record) => ({
      prRef: record.prRef, headSha: record.headSha, recordedAt: record.recordedAt,
    })),
  };
  return {
    ...withoutApproval,
    stage: 'in-progress',
    updatedAt: now,
    history: [...item.history, event],
  };
}

export function reopenChecksPassedForGate(item: Extract<WorkItem, { readonly stage: 'checks-passed' }>, now: string): WorkItem {
  const { gate: _retired, ...withoutGate } = item;
  const event: WorkEvent = { at: now, from: 'checks-passed', to: 'in-progress', cause: 'gate', note: 'repeat gate started' };
  return {
    ...withoutGate,
    stage: 'in-progress',
    updatedAt: now,
    history: [...item.history, event],
  };
}
