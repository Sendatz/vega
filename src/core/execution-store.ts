import { readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { ensureDir, writeJsonAtomic } from './cache.js';
import { acquireEconomicsLock } from './economics-store.js';
import { type ExecutionCost, parseExecutionCost } from './execution-cost.js';
import { releaseLock } from './lock.js';

const STRING_TOKEN = /"[^"\\]*(?:\\.[^"\\]*)*"(\s*:)?/g;

function reject(message = 'Invalid execution cost store'): never {
  throw new Error(message);
}

function countKeys(value: unknown): number {
  if (typeof value !== 'object' || value === null) return 0;
  return Object.values(value).reduce<number>((total, child) => total + countKeys(child), Array.isArray(value) ? 0 : Object.keys(value).length);
}

function identity({ runId, jobId, attempt, phase, executionId }: ExecutionCost): string {
  return JSON.stringify([runId, jobId, attempt, phase, executionId]);
}

function decode<T>(content: string, parse: (value: unknown) => T, invalid: string): T {
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    return reject(invalid);
  }
  const parsed = parse(value);
  const writtenKeys = [...content.matchAll(STRING_TOKEN)].filter((token) => token[1] !== undefined).length;
  if (writtenKeys !== countKeys(value)) return reject(invalid);
  return parsed;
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
    content = await readFile(filePath, 'utf8');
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
