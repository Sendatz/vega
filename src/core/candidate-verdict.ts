import type { VerdictRecord, WorkItem, WorkVerdictRef } from '../types.js';
import { verdictPrKey } from './verdict-ledger.js';

type ReviewLink = Pick<WorkItem, 'id' | 'pr'> & {
  readonly verdict?: Pick<WorkVerdictRef, 'prRef' | 'headSha'>;
};

export function candidateVerdict(
  records: readonly VerdictRecord[], items: readonly ReviewLink[], prNumber: number, headSha: string,
): VerdictRecord | undefined {
  const pr = String(prNumber);
  const direct = records.filter((record) => verdictPrKey(record.prRef) === pr);
  const linked = items.flatMap((item) => {
    const { verdict } = item;
    if (item.pr !== prNumber || verdict?.prRef !== `work:${item.id}`) return [];
    return records.filter((record) => record.prRef === verdict.prRef && record.headSha === verdict.headSha);
  });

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
