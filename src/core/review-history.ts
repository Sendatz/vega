import type { RejectedChange, VerdictRecord, WorkItem } from '../types.js';
import { execGit } from './git.js';
import { isRejectedChange, matchesRejectedChange } from './review-rejection.js';
import { hasRejectedTaskChange } from './verdict-ledger.js';

export interface RejectedLinkedWorkChangeInput {
  readonly root: string;
  readonly item: WorkItem;
  readonly records: readonly VerdictRecord[];
  readonly prRef: string;
  readonly patch: { readonly headSha: string; readonly deltaFingerprint: string };
  readonly discoveredPr?: number;
}

export async function rejectedLinkedWorkChangeReason({
  root,
  item,
  records,
  prRef,
  patch,
  discoveredPr,
}: RejectedLinkedWorkChangeInput): Promise<string | undefined> {
  const treeSha = (await execGit(root, ['rev-parse', '--verify', '--end-of-options', `${patch.headSha}^{tree}`])).trim();
  const candidate: RejectedChange = {
    headSha: patch.headSha,
    treeSha,
    deltaFingerprint: patch.deltaFingerprint,
  };
  if (!isRejectedChange(candidate)) throw new TypeError('Invalid rejected change');
  const rejectedByWork = item.history.some((event) =>
    event.rejectedChange !== undefined && matchesRejectedChange(candidate, event.rejectedChange));
  const linkedPrs = [...new Set([item.pr, discoveredPr].filter((pr): pr is number => pr !== undefined))];
  const lookupPrs: readonly (number | undefined)[] = linkedPrs.length === 0 ? [undefined] : linkedPrs;
  const rejectedByLedger = lookupPrs.some((linkedPr) => hasRejectedTaskChange(records, prRef, {
    candidate,
    taskId: item.id,
    ...(linkedPr === undefined ? {} : { linkedPr }),
  }));
  return rejectedByWork || rejectedByLedger
    ? 'This change was already rejected. Modify the change and run checks again.'
    : undefined;
}
