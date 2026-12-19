import { constants } from 'node:fs';
import { appendFile, open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { FormalLastRunSummary, GateReport, StackId, TestRunResult } from '../types.js';
import { ensureDir, isDefinitelyMissingPath, readJsonIfExists, writeJsonAtomic } from './cache.js';

export interface GateLogEntry extends Pick<GateReport, 'stack' | 'worktreeRoot' | 'baseSha' | 'status' | 'totalDurationMs'> {
  readonly timestamp: string;
}

interface TestTiming extends Pick<TestRunResult, 'mode' | 'status' | 'durationMs'> {
  readonly timestamp: string;
  readonly worktreeId: string;
}

export async function appendTestTiming(evidenceDir: string, entry: TestTiming): Promise<void> {
  const { O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK, O_WRONLY } = constants;
  if (!O_NOFOLLOW) return;
  await ensureDir(evidenceDir);
  const path = join(evidenceDir, 'test-timings.jsonl');
  const file = await open(path, O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK | O_WRONLY, 0o600);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || (info.mode & 0o777) !== 0o600) return;
    const { timestamp, mode, status, durationMs, worktreeId } = entry;
    await file.appendFile(`${JSON.stringify({ timestamp, mode, status, durationMs, worktreeId })}\n`);
  } finally {
    await file.close();
  }
}

const stackIds = {
  'node-ts': true, nextjs: true, nestjs: true, vue: true, flutter: true, mcp: true, infra: true, generic: true,
} satisfies Record<StackId, true>;

const escapeCodes: Readonly<Record<string, string>> = { '\\': '\\', '\t': 't', '\r': 'r', '\n': 'n' };
const unescapeCodes: Readonly<Record<string, string>> = { '\\': '\\', t: '\t', r: '\r', n: '\n' };

export async function appendGateLog(evidenceDir: string, entry: GateLogEntry): Promise<void> {
  const { timestamp, stack, worktreeRoot, baseSha, status, totalDurationMs } = entry;
  const row = [timestamp, stack, worktreeRoot, baseSha, status, String(totalDurationMs)]
    .map((field) => field.replace(/[\\\t\r\n]/g, (character) => `\\${escapeCodes[character]}`))
    .join('\t');
  await ensureDir(evidenceDir);
  await appendFile(join(evidenceDir, 'gate-log.tsv'), `${row}\n`, { mode: 0o600 });
}

function isStackId(value: string): value is StackId {
  return Object.hasOwn(stackIds, value);
}

function parseRow(row: string, index: number): GateLogEntry {
  const fields = row.split('\t').map((field) =>
    field.replace(/\\([\\trn])/g, (escape: string, code: string) => unescapeCodes[code] ?? escape));
  const [timestamp, stack, worktreeRoot, baseSha, status, duration] = fields;
  const totalDurationMs = Number(duration);
  if (
    fields.length !== 6 || !timestamp || stack === undefined || !isStackId(stack)
    || worktreeRoot === undefined || baseSha === undefined
    || (status !== 'pass' && status !== 'fail' && status !== 'error')
    || !duration || !Number.isFinite(totalDurationMs) || totalDurationMs < 0
  ) {
    throw new Error(`Invalid gate log row ${index + 1}`);
  }
  return { timestamp, stack, worktreeRoot, baseSha, status, totalDurationMs };
}

export async function readGateLog(evidenceDir: string): Promise<GateLogEntry[]> {
  const path = join(evidenceDir, 'gate-log.tsv');
  if (isDefinitelyMissingPath(path)) return [];
  try {
    const text = await readFile(path, 'utf8');
    const rows = text.split(/\r?\n/);
    if (rows.at(-1) === '') rows.pop();
    return rows.map(parseRow);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
    throw error;
  }
}

const FORMAL_LAST_RUN_FILE = 'formal-last-run.json';

export async function saveFormalLastRun(evidenceDir: string, summary: FormalLastRunSummary): Promise<void> {
  await ensureDir(evidenceDir);
  await writeJsonAtomic(join(evidenceDir, FORMAL_LAST_RUN_FILE), summary);
}

export async function loadFormalLastRun(evidenceDir: string): Promise<FormalLastRunSummary | undefined> {
  const raw = await readJsonIfExists(join(evidenceDir, FORMAL_LAST_RUN_FILE)).catch(() => undefined);
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (
    record.version !== 1
    || typeof record.ranAt !== 'string'
    || (record.status !== 'pass' && record.status !== 'fail' && record.status !== 'error')
    || !Array.isArray(record.models)
    || !Array.isArray(record.warnings)
  ) {
    return undefined;
  }
  return raw as FormalLastRunSummary;
}
