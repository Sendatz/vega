import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { CachePaths } from '../types.js';

export interface TrailEntry {
  readonly timestamp: string;
  readonly jobId: string;
  readonly runId?: string;
  readonly files?: readonly string[];
  readonly status: 'planned' | 'started' | 'succeeded' | 'failed' | 'skipped';
  readonly candidateId?: string;
  readonly targetId?: string;
  readonly summary?: string;
  readonly durationMs?: number;
}

export interface StoredCandidate {
  readonly id: string;
  readonly title: string;
  readonly prompt: string;
  readonly impact: number;
  readonly effort: number;
  readonly confidence?: number;
  readonly role?: string;
  readonly cwd?: string;
}

export interface MorningDigestReport {
  readonly generatedAt: string;
  readonly since: string;
  readonly counts: Readonly<Record<TrailEntry['status'], number>>;
  readonly outcomes: readonly TrailEntry[];
  readonly nextCandidates: readonly StoredCandidate[];
}

const trailName = 'trail.jsonl';
const candidatesName = 'candidates.json';

export function resolveOutcomeDir(cachePaths: Pick<CachePaths, 'worktreeDir'>): string {
  return join(cachePaths.worktreeDir, 'outcomes');
}

export function computeRoiScore({
  impact, effort, confidence = 1,
}: Pick<StoredCandidate, 'impact' | 'effort' | 'confidence'>): number {
  if (!hasValidRoi(impact, effort, confidence)) {
    throw new Error('ROI requires non-negative finite impact, positive finite effort, and confidence between zero and one');
  }
  return impact * confidence / effort;
}

function hasValidRoi(impact: unknown, effort: unknown, confidence: unknown = 1): boolean {
  return typeof impact === 'number' && Number.isFinite(impact) && impact >= 0
    && typeof effort === 'number' && Number.isFinite(effort) && effort > 0
    && typeof confidence === 'number' && confidence >= 0 && confidence <= 1
    && Number.isFinite(impact * confidence / effort);
}

export function rankCandidates(candidates: readonly StoredCandidate[]): StoredCandidate[] {
  return candidates.map((candidate) => ({ candidate, score: computeRoiScore(candidate) }))
    .sort((left, right) => right.score - left.score || compareIds(left.candidate.id, right.candidate.id))
    .map(({ candidate }) => candidate);
}

function compareIds(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonBlank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isCandidate(value: unknown): value is StoredCandidate {
  if (!isRecord(value)) return false;
  const { id, title, prompt, impact, effort, confidence, role, cwd } = value;
  return isNonBlank(id) && isNonBlank(title) && isNonBlank(prompt)
    && hasValidRoi(impact, effort, confidence)
    && (role === undefined || isNonBlank(role)) && (cwd === undefined || isNonBlank(cwd));
}

function validateCandidates(value: unknown): asserts value is readonly StoredCandidate[] {
  if (!Array.isArray(value) || !value.every(isCandidate)) throw new Error('Invalid stored candidate');
  if (new Set(value.map(({ id }) => id)).size !== value.length) throw new Error('Duplicate candidate ID');
}

export async function loadCandidates(outcomeDir: string): Promise<readonly StoredCandidate[]> {
  const text = await readOptionalFile(join(outcomeDir, candidatesName));
  if (text === undefined) return [];
  const candidates: unknown = JSON.parse(text);
  validateCandidates(candidates);
  return candidates;
}

export async function saveCandidates(outcomeDir: string, candidates: readonly StoredCandidate[]): Promise<void> {
  validateCandidates(candidates);
  await mkdir(outcomeDir, { recursive: true, mode: 0o700 });
  const path = join(outcomeDir, candidatesName);
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(candidates, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

export function candidatesToJobs(candidates: readonly StoredCandidate[]) {
  return candidates.map(({ id, role = 'implement', prompt, cwd }) => ({
    id, role, prompt, ...(cwd === undefined ? {} : { cwd }),
  }));
}

function isTrailEntry(value: unknown): value is TrailEntry {
  if (!isRecord(value)) return false;
  const { timestamp, jobId, runId, files, status, candidateId, targetId, summary, durationMs } = value;
  return typeof timestamp === 'string' && Number.isFinite(Date.parse(timestamp))
    && typeof jobId === 'string' && jobId.length > 0
    && (runId === undefined || (typeof runId === 'string' && runId.trim() !== ''))
    && (files === undefined || (Array.isArray(files) && files.every((file) => typeof file === 'string' && file !== '')))
    && (status === 'planned' || status === 'started' || status === 'succeeded' || status === 'failed' || status === 'skipped')
    && (candidateId === undefined || typeof candidateId === 'string')
    && (targetId === undefined || typeof targetId === 'string')
    && (summary === undefined || typeof summary === 'string')
    && (durationMs === undefined || (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0));
}

function isMissing(error: unknown): boolean {
  return isRecord(error) && error.code === 'ENOENT';
}

function readOptionalFileSync(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

async function readOptionalFile(path: string): Promise<string | undefined> {
  return readOptionalFileSync(path);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (isRecord(error) && error.code === 'ESRCH') return false;
    if (isRecord(error) && error.code === 'EPERM') return true;
    throw error;
  }
}

function readLockTicketsSync(dir: string, ownName: string): { name: string; ticket: number }[] {
  const tickets: { name: string; ticket: number }[] = [];
  for (const name of readdirSync(dir)) {
    if (name === ownName) continue;
    const match = /^([1-9]\d*)-[\w-]+\.lock(\.tmp)?$/.exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid > 2_147_483_647) continue;
    const path = join(dir, name);
    if (!isProcessAlive(pid)) {
      rmSync(path, { force: true });
      continue;
    }
    if (match[2]) continue;
    const text = readOptionalFileSync(path);
    if (text === undefined) continue;
    const ticket = Number(text);
    if (!Number.isSafeInteger(ticket) || ticket < 0) throw new Error(`Invalid outcome lock: ${name}`);
    tickets.push({ name, ticket });
  }
  return tickets;
}

const inProcessTrailQueues = new Map<string, Promise<void>>();

async function withInProcessTrailQueue<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const prev = inProcessTrailQueues.get(path) ?? Promise.resolve();
  let releaseQueue: (() => void) | undefined;
  const current = new Promise<void>((resolve) => { releaseQueue = resolve; });
  const tail = prev.then(() => current);
  inProcessTrailQueues.set(path, tail);
  await prev;
  try {
    return await fn();
  } finally {
    releaseQueue?.();
    if (inProcessTrailQueues.get(path) === tail) {
      inProcessTrailQueues.delete(path);
    }
  }
}

async function withTrailLock<T>(path: string, action: () => T | Promise<T>): Promise<T> {
  return withInProcessTrailQueue(path, async () => {
    const dir = `${path}.locks`;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const name = `${process.pid}-${randomUUID()}.lock`;
    const lock = join(dir, name);
    const pending = `${lock}.tmp`;
    writeFileSync(lock, '0', { flag: 'wx', mode: 0o600 });
    try {
      const tickets = readLockTicketsSync(dir, name);
      const ticket = tickets.reduce((max, entry) => Math.max(max, entry.ticket), 0) + 1;
      writeFileSync(pending, String(ticket), { flag: 'wx', mode: 0o600 });
      renameSync(pending, lock);
      const deadline = performance.now() + 10_000;
      for (;;) {
        const others = readLockTicketsSync(dir, name);
        const blocked = others.some((other) => other.ticket === 0 || other.ticket < ticket
          || (other.ticket === ticket && other.name < name));
        if (!blocked) return await action();
        if (performance.now() >= deadline) throw new Error(`Timed out waiting for outcome trail lock: ${path}`);
        await delay(10);
      }
    } finally {
      rmSync(lock, { force: true });
      rmSync(pending, { force: true });
    }
  });
}

function appendTrailLineSync(path: string, entry: TrailEntry): void {
  const fd = openSync(path, 'a+', 0o600);
  try {
    const { size } = fstatSync(fd);
    let separator = '';
    if (size > 0) {
      const lastByte = Buffer.alloc(1);
      readSync(fd, lastByte, 0, 1, size - 1);
      if (lastByte[0] !== 10) separator = '\n';
    }
    writeSync(fd, `${separator}${JSON.stringify(entry)}\n`, undefined, 'utf8');
  } finally {
    closeSync(fd);
  }
}

export async function appendOutcomeTrail(outcomeDir: string, entry: TrailEntry): Promise<void> {
  if (!isTrailEntry(entry)) throw new Error('Invalid outcome trail entry');
  const path = join(outcomeDir, trailName);
  await withTrailLock(path, () => appendTrailLineSync(path, entry));
}

export async function readOutcomeTrail(outcomeDir: string): Promise<TrailEntry[]> {
  const text = await readOptionalFile(join(outcomeDir, trailName));
  if (text === undefined) return [];
  const entries: TrailEntry[] = [];
  for (const [index, line] of text.split('\n').entries()) {
    if (!line.trim()) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch (error) {
      if (error instanceof SyntaxError) continue;
      throw error;
    }
    if (!isTrailEntry(entry)) throw new Error(`Invalid outcome trail entry on line ${index + 1}`);
    entries.push(entry);
  }
  return entries;
}

export function buildMorningDigest(
  candidates: readonly StoredCandidate[],
  entries: readonly TrailEntry[],
  { now = new Date(), since = new Date(now.getTime() - 86_400_000) }: {
    readonly now?: Date;
    readonly since?: Date;
  } = {},
): MorningDigestReport {
  const end = now.getTime();
  const start = since.getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) throw new Error('Invalid digest time window');
  const latest = new Map<string, { entry: TrailEntry; time: number }>();
  const completed = new Set<string>();
  for (const entry of entries) {
    const time = Date.parse(entry.timestamp);
    if (!Number.isFinite(time) || time > end) continue;
    if (entry.status === 'succeeded') completed.add(entry.candidateId ?? entry.jobId);
    if (time < start) continue;
    const prior = latest.get(entry.jobId);
    if (!prior || time >= prior.time) latest.set(entry.jobId, { entry, time });
  }
  const outcomes = [...latest.values()]
    .sort((left, right) => right.time - left.time || compareIds(left.entry.jobId, right.entry.jobId))
    .map(({ entry }) => entry);
  const counts = { planned: 0, started: 0, succeeded: 0, failed: 0, skipped: 0 };
  for (const entry of outcomes) counts[entry.status] += 1;
  return {
    generatedAt: now.toISOString(),
    since: since.toISOString(),
    counts,
    outcomes,
    nextCandidates: rankCandidates(candidates.filter(({ id }) => !completed.has(id))),
  };
}

function formatDigest(report: MorningDigestReport, markdown: boolean): string {
  const heading = markdown ? '# ' : '';
  const section = markdown ? '## ' : '';
  const clean = (value: string) => {
    const line = value.replace(/\s+/g, ' ').trim();
    return markdown ? line.replace(/[\\`*_\[\]{}()#+.!|<>&]/g, '\\$&') : line;
  };
  const totals = Object.entries(report.counts).map(([status, count]) => `${count} ${status}`).join(', ');
  const outcomes = report.outcomes.map(({ jobId, status, summary, targetId }) => {
    const target = targetId ? ` (${clean(targetId)})` : '';
    return `- ${clean(jobId)} — ${status}${target}${summary ? ` — ${clean(summary)}` : ''}`;
  });
  const candidates = report.nextCandidates.map((candidate) => (
    `- ${clean(candidate.title)} (${clean(candidate.id)}) — ROI ${computeRoiScore(candidate).toFixed(2)}`
  ));
  return [
    `${heading}Morning digest`,
    `${report.since} to ${report.generatedAt}`,
    totals,
    '',
    `${section}Outcomes`,
    '',
    ...(outcomes.length ? outcomes : ['No job outcomes in this period.']),
    '',
    `${section}Next candidates`,
    '',
    ...(candidates.length ? candidates : ['No pending candidates.']),
    '',
  ].join('\n');
}

export function formatMorningDigestText(report: MorningDigestReport): string {
  return formatDigest(report, false);
}

export function formatMorningDigestMarkdown(report: MorningDigestReport): string {
  return formatDigest(report, true);
}
