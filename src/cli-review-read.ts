import { rejectedLinkedWorkChangeReason } from './core/review-history.js';
import { defaultWorkStorePath, loadWorkStore } from './core/work.js';
import { resolveLinkedWorkItem } from './cli-review-task.js';
import type { VerdictRecord } from './types.js';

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
  return rejectedLinkedWorkChangeReason({ root, item, records, prRef, patch });
}
