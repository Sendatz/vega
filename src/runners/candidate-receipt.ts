import { join } from 'node:path';
import {
  createFeatureReceipt, hashFeatureArtifacts, verifyFeatureReceipt, type FeatureReceiptExpectation, type FeatureRecord,
} from '../core/feature-receipt.js';
import { InvalidStoredEvidence, readReceipt, writeReceipt, type ReceiptStore } from './receipt-files.js';
import { loadRecord, storeObservation } from './receipt-observation.js';

export type CandidateReceiptInput = Omit<FeatureReceiptExpectation, 'records' | 'unattended'>;

interface ReceiptOutcome {
  readonly reasons: readonly string[];
  readonly receiptPath?: string;
}

export async function publishCandidateReceipt(
  store: ReceiptStore, input: CandidateReceiptInput, records: readonly FeatureRecord[],
): Promise<ReceiptOutcome> {
  const receipt = createFeatureReceipt({ ...input, features: records.map((record) => hashFeatureArtifacts(record)) });
  const verification = verifyFeatureReceipt(receipt, { ...input, records, unattended: true });
  if (!verification.valid) return { reasons: [verification.reason] };

  const observations: object[] = [];
  for (const record of records) observations.push(await storeObservation(store, record));
  await writeReceipt(store, JSON.stringify({ receipt, observations }));
  return { reasons: [], receiptPath: join(store.directory, 'receipt.json') };
}

function parseBundle(raw: string): { readonly receipt: unknown; readonly observations: readonly unknown[] } {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error: unknown) {
    if (error instanceof SyntaxError) throw new InvalidStoredEvidence('Stored receipt is malformed.');
    throw error;
  }
  if (typeof value !== 'object' || value === null || !('receipt' in value)
    || !('observations' in value) || !Array.isArray(value.observations)) {
    throw new InvalidStoredEvidence('Stored receipt is malformed.');
  }
  return { receipt: value.receipt, observations: value.observations };
}

export async function reloadCandidateReceipt(directory: string, input: CandidateReceiptInput): Promise<ReceiptOutcome> {
  const { receipt, observations } = parseBundle(await readReceipt(directory));
  const records: FeatureRecord[] = [];
  for (const raw of observations) records.push(await loadRecord(directory, raw, input.required));
  const verification = verifyFeatureReceipt(receipt, { ...input, records, unattended: true });
  return verification.valid
    ? { reasons: [], receiptPath: join(directory, 'receipt.json') }
    : { reasons: [verification.reason] };
}
