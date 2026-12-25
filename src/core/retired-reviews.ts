import { dirname } from 'node:path';
import type { RetiredReview, VerdictRecord } from '../types.js';
import { defaultWorkStorePath, loadWorkStore } from './work.js';

function isRetiredReview(value: unknown): value is RetiredReview {
  return typeof value === 'object' && value !== null
    && 'prRef' in value && typeof value.prRef === 'string'
    && 'headSha' in value && typeof value.headSha === 'string'
    && 'recordedAt' in value && typeof value.recordedAt === 'string';
}

function retiredBy({ retiredReviews }: { readonly retiredReviews?: unknown }): readonly RetiredReview[] {
  if (retiredReviews === undefined) return [];
  if (!Array.isArray(retiredReviews) || !retiredReviews.every(isRetiredReview)) {
    throw new Error('Invalid retired reviews in the work store.');
  }
  return retiredReviews;
}

function reviewKey({ prRef, headSha, recordedAt }: RetiredReview): string {
  return JSON.stringify([prRef, headSha, recordedAt]);
}

export async function markRetiredReviews(
  ledgerPath: string, records: readonly VerdictRecord[],
): Promise<readonly VerdictRecord[]> {
  if (records.every(({ decision }) => decision === 'fail')) return records;
  const { items } = await loadWorkStore(defaultWorkStorePath(dirname(ledgerPath)));
  const retired = new Set<string>();
  for (const { history } of items) {
    for (const event of history) {
      for (const review of retiredBy(event)) retired.add(reviewKey(review));
    }
  }
  if (retired.size === 0) return records;
  return records.map((record): VerdictRecord =>
    record.decision !== 'fail' && retired.has(reviewKey(record)) ? { ...record, retired: true } : record);
}
