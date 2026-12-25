import type { VerdictRecord, WorkEvent, WorkItem } from '../types.js';
import { parseTaskId } from './work.js';

export function verdictPrKey(prRef: string): string {
  return prRef.replace(/^#(?=\d+$)/, '');
}

export function reviewScopeKeys(
  prRef: string, scope: { readonly taskId?: string; readonly linkedPr?: number },
): ReadonlySet<string> {
  const keys = new Set([verdictPrKey(prRef)]);
  if (scope.taskId === undefined) return keys;
  keys.add(`work:${scope.taskId}`);
  const parsed = parseTaskId(scope.taskId);
  if (parsed !== undefined) {
    keys.add(`work:task-${parsed.seq}`);
    keys.add(`work:w${parsed.seq}`);
  }
  if (scope.linkedPr !== undefined) keys.add(String(scope.linkedPr));
  return keys;
}

function taskReviewKeys(item: WorkItem): ReadonlySet<string> {
  const prRef = 'verdict' in item ? item.verdict.prRef : `work:${item.id}`;
  return reviewScopeKeys(prRef, { taskId: item.id, ...(item.pr === undefined ? {} : { linkedPr: item.pr }) });
}

function approvesScopeOf({ scopeDecision }: WorkEvent, record: VerdictRecord): boolean {
  if (scopeDecision?.decision !== 'approve') return false;
  const { target, verifierId } = scopeDecision;
  return target.headSha === record.headSha && target.baseSha === record.baseSha
    && target.ownerId.trim() === record.ownerId.trim() && verifierId.trim() === record.verifierId.trim();
}

function hasLaterOrdinaryReview(history: readonly WorkEvent[], index: number, recordedAt: string): boolean {
  const recorded = Date.parse(recordedAt);
  return history.slice(index + 1).some((event) => event.to === 'review-passed'
    && event.scopeDecision === undefined && Date.parse(event.at) <= recorded);
}

export function scopeBoundReviews(items: readonly WorkItem[]): (record: VerdictRecord) => boolean {
  const scoped = items
    .filter(({ history }) => history.some(({ scopeDecision }) => scopeDecision?.decision === 'approve'))
    .map((item) => ({ keys: taskReviewKeys(item), history: item.history }));
  return (record) => record.decision !== 'fail' && scoped.some(({ keys, history }) =>
    keys.has(verdictPrKey(record.prRef)) && history.some((event, index) =>
      approvesScopeOf(event, record) && !hasLaterOrdinaryReview(history, index, record.recordedAt)));
}

export function reviewCoversHead(record: VerdictRecord, headSha: string): boolean {
  return record.scopeBound === undefined || record.headSha === headSha;
}
