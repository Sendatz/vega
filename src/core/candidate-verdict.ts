import type { VerdictRecord, WorkItem, WorkVerdictRef } from '../types.js';
import { reviewCoversHead, verdictPrKey } from './review-scope-binding.js';

type ReviewLink = Pick<WorkItem, 'id' | 'pr'> & {
  readonly verdict?: Pick<WorkVerdictRef, 'prRef' | 'headSha'>;
};

type LandingTask = Pick<WorkItem, 'id' | 'pr'> & {
  readonly binding: Pick<WorkItem['binding'], 'branch'>;
  readonly verdict?: WorkVerdictRef;
};

interface LandingTarget {
  readonly prNumber: number;
  readonly headBranch: string;
  readonly headSha: string;
  readonly patchId: string;
}

export function findVerdict(records: readonly VerdictRecord[], prRef: string): VerdictRecord | undefined {
  const exact = records.find((record) => record.prRef === prRef);
  if (exact !== undefined && exact.retired === undefined) return exact;
  const alias = verdictPrKey(prRef);
  const matches = records.filter((record) => verdictPrKey(record.prRef) === alias);
  return matches.find(({ retired }) => retired === undefined) ?? exact ?? matches[0];
}

function activeReviews(ledger: readonly VerdictRecord[], items: readonly ReviewLink[], prNumber: number) {
  const records = ledger.filter(({ retired }) => retired === undefined);
  const direct = records.filter((record) => verdictPrKey(record.prRef) === String(prNumber));
  const linked = items.flatMap((item) => {
    const { verdict } = item;
    if (item.pr !== prNumber || verdict?.prRef !== `work:${item.id}`) return [];
    return records.filter((record) => record.prRef === verdict.prRef && record.headSha === verdict.headSha);
  });
  return { direct, linked };
}

function selectReview(
  ledger: readonly VerdictRecord[], items: readonly ReviewLink[], prNumber: number, headSha: string,
): VerdictRecord | undefined {
  const pr = String(prNumber);
  const { direct, linked } = activeReviews(ledger, items, prNumber);
  const currentDirect = direct.filter((record) => record.headSha === headSha);
  const currentLinked = linked.filter((record) => record.headSha === headSha);
  const refusal = currentDirect.find((record) => record.decision === 'fail')
    ?? currentLinked.find((record) => record.decision === 'fail');
  if (refusal !== undefined) return refusal;
  if (currentDirect.length > 0) return currentDirect.length === 1 ? currentDirect[0] : undefined;
  if (currentLinked.length > 1) return undefined;
  if (currentLinked.length === 1 && direct.every((record) => record.patchId !== 'empty')) return currentLinked[0];

  return direct.find((record) => record.prRef === pr) ?? direct[0] ?? (linked.length === 1 ? linked[0] : undefined);
}

export function candidateVerdict(
  ledger: readonly VerdictRecord[], items: readonly ReviewLink[], prNumber: number, headSha: string,
): VerdictRecord | undefined {
  const selected = selectReview(ledger, items, prNumber, headSha);
  return selected !== undefined && reviewCoversHead(selected, headSha) ? selected : undefined;
}

function isStoredReview(record: VerdictRecord, { prRef, patchId, recordedAt }: WorkVerdictRef): boolean {
  return record.retired === undefined && record.prRef === prRef
    && record.patchId === patchId && record.recordedAt === recordedAt;
}

function landingLinks(
  ledger: readonly VerdictRecord[], items: readonly LandingTask[], { prNumber, headBranch }: LandingTarget,
): readonly ReviewLink[] {
  return items.flatMap(({ id, pr, binding, verdict }): readonly ReviewLink[] => {
    const relevant = pr === undefined ? binding.branch === headBranch : pr === prNumber;
    if (!relevant) return [];
    if (verdict === undefined) return [{ id, pr: prNumber }];
    const { prRef } = verdict;
    const reviewedHeads = ledger.filter((record) => isStoredReview(record, verdict)).map((record) => record.headSha);
    return [...new Set([verdict.headSha, ...reviewedHeads])]
      .map((reviewedHead) => ({ id, pr: prNumber, verdict: { prRef, headSha: reviewedHead } }));
  });
}

export function landingVerdict(
  ledger: readonly VerdictRecord[], items: readonly LandingTask[], target: LandingTarget,
): VerdictRecord | undefined {
  const { prNumber, headSha, patchId } = target;
  const links = landingLinks(ledger, items, target);
  const scope = new Set([String(prNumber), ...links.flatMap(({ id, verdict }) =>
    verdict === undefined ? [`work:${id}`] : [`work:${id}`, verdictPrKey(verdict.prRef)])]);
  if (!ledger.some((record) => scope.has(verdictPrKey(record.prRef)))) {
    const unbound = ledger.filter((record) => record.retired === undefined && record.patchId === patchId);
    const [only] = unbound;
    return unbound.length === 1 && only !== undefined && reviewCoversHead(only, headSha) ? only : undefined;
  }

  const selected = selectReview(ledger, links, prNumber, headSha);
  if (selected === undefined || selected.headSha === headSha) return selected;
  const { direct, linked } = activeReviews(ledger, links, prNumber);
  const sameRef = ledger.filter((record) => record.retired === undefined && record.prRef === selected.prRef);
  const refusal = [...direct, ...linked, ...sameRef].find((record) =>
    record.decision === 'fail' && (record.headSha === headSha || record.patchId === patchId));
  if (refusal !== undefined) return refusal;
  const carries = direct.includes(selected)
    || items.some(({ verdict }) => verdict !== undefined && isStoredReview(selected, verdict));
  return carries && reviewCoversHead(selected, headSha) ? selected : undefined;
}
