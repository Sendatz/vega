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

function isActiveOrdinaryReview(item: WorkItem, record: VerdictRecord): boolean {
  if (item.stage !== 'review-passed' && item.stage !== 'merged') return false;
  const { gate, verdict, history } = item;
  const approval = history.findLast(({ to }) => to === 'review-passed');
  return approval !== undefined && approval.scopeDecision === undefined
    && verdict.prRef === record.prRef && verdict.recordedAt === record.recordedAt
    && verdict.patchId === record.patchId && verdict.verifierId.trim() === record.verifierId.trim()
    && gate.headSha === record.headSha && gate.baseSha === record.baseSha;
}

export function scopeBoundReviews(items: readonly WorkItem[]): (record: VerdictRecord) => boolean {
  const scoped = items
    .filter(({ history }) => history.some(({ scopeDecision }) => scopeDecision?.decision === 'approve'))
    .map((item) => ({ item, keys: taskReviewKeys(item) }));
  return (record) => record.decision !== 'fail' && scoped.some(({ item, keys }) =>
    keys.has(verdictPrKey(record.prRef)) && item.history.some((event) => approvesScopeOf(event, record))
      && !isActiveOrdinaryReview(item, record));
}

export function reviewCoversHead(record: VerdictRecord, headSha: string): boolean {
  return record.scopeBound === undefined || record.headSha === headSha;
}
