import { execGit } from './core/git.js';
import { isRejectedChange, matchesRejectedChange } from './core/review-rejection.js';
import { hasRejectedTaskChange } from './core/verdict-ledger.js';
import { defaultWorkStorePath, loadWorkStore } from './core/work.js';
import { resolveLinkedWorkItem } from './cli-review-task.js';
import type { RejectedChange, VerdictRecord } from './types.js';

export async function rejectedLinkedWorkReason({
  root,
  evidenceDir,
  records,
  prRef,
  patch,
}: {
  readonly root: string;
  readonly evidenceDir: string;
  readonly records: readonly VerdictRecord[];
  readonly prRef: string;
  readonly patch: { readonly headSha: string; readonly deltaFingerprint: string };
}): Promise<string | undefined> {
  const store = await loadWorkStore(defaultWorkStorePath(evidenceDir));
  const item = resolveLinkedWorkItem(store, prRef);
  if (item === undefined) return undefined;
  const treeSha = (await execGit(root, ['rev-parse', '--verify', '--end-of-options', `${patch.headSha}^{tree}`])).trim();
  const candidate: RejectedChange = {
    headSha: patch.headSha,
    treeSha,
    deltaFingerprint: patch.deltaFingerprint,
  };
  if (!isRejectedChange(candidate)) throw new TypeError('Invalid rejected change');
  const rejectedByWork = item.history.some((event) =>
    event.rejectedChange !== undefined && matchesRejectedChange(candidate, event.rejectedChange));
  const linked = item.pr === undefined ? {} : { linkedPr: item.pr };
  const rejectedByLedger = hasRejectedTaskChange(records, prRef, { candidate, taskId: item.id, ...linked });
  return rejectedByWork || rejectedByLedger
    ? 'This change was already rejected. Modify the change and run checks again.'
    : undefined;
}
