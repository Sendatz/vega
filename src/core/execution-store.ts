import { dirname } from 'node:path';
import { ensureDir, writeJsonAtomic } from './cache.js';
import { acquireEconomicsLock } from './economics-store.js';
import { type ExecutionCost, parseExecutionCost } from './execution-cost.js';
import { releaseLock } from './lock.js';
import { readObservationFile } from './observation-file.js';
import { parseUniqueObservationJson } from './observation-json.js';

function reject(message = 'Invalid execution cost store'): never {
  throw new Error(message);
}

function identity({ runId, jobId, attempt, phase, executionId }: ExecutionCost): string {
  return JSON.stringify([runId, jobId, attempt, phase, executionId]);
}

function decode<T>(content: string, parse: (value: unknown) => T, invalid: string): T {
  const decoded = parseUniqueObservationJson(content);
  return decoded.ok ? parse(decoded.value) : reject(invalid);
}

function parseStore(content: string): readonly ExecutionCost[] {
  const rows = decode(content, (value) => Array.isArray(value) ? value.map(parseExecutionCost) : reject(), 'Invalid execution cost store');
  if (new Set(rows.map(identity)).size !== rows.length) return reject();
  return rows;
}

export function parseExecutionRecord(content: string): ExecutionCost {
  return decode(content, parseExecutionCost, 'Invalid execution cost');
}

export async function readExecutionCosts(filePath: string): Promise<readonly ExecutionCost[]> {
  let content: string;
  try {
    content = await readObservationFile(filePath);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
    throw error;
  }
  return parseStore(content);
}

export async function recordExecutionCost(filePath: string, input: unknown): Promise<'recorded' | 'unchanged'> {
  const cost = parseExecutionCost(input);
  await ensureDir(dirname(filePath));
  const lock = await acquireEconomicsLock(filePath);
  try {
    const rows = await readExecutionCosts(filePath);
    const recorded = rows.find((row) => identity(row) === identity(cost));
    if (!recorded) {
      await writeJsonAtomic(filePath, [...rows, cost]);
      return 'recorded';
    }
    if (JSON.stringify(recorded) !== JSON.stringify(cost)) {
      throw new Error('Execution cost conflicts with a recorded observation');
    }
    return 'unchanged';
  } finally {
    await releaseLock(lock);
  }
}
