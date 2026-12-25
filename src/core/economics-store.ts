import { appendFile, readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { isAgentHarness, type AgentHarness } from './agent-router.js';
import { ensureDir } from './cache.js';
import { acquireLock, readInProcessLockEpoch, releaseLock, waitForInProcessLockRelease } from './lock.js';
import type { LockHandle } from './lock.js';
import { hasCode } from './lock-owner.js';
import { latestPerRun, type ModelRunSample } from './routing-economics.js';
import { classifyTaskModel } from './task-model.js';

const repoIdPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonBlank(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string';
}

function isOptionalCost(value: unknown): value is number | undefined {
  return value === undefined || (typeof value === 'number' && Number.isFinite(value) && value >= 0);
}

function isOptionalAttempt(value: unknown): value is number | undefined {
  return value === undefined || (typeof value === 'number' && Number.isInteger(value) && value >= 0);
}

function isOptionalHarness(harness: unknown, model: unknown): harness is AgentHarness | undefined {
  return harness === undefined || (isAgentHarness(harness) && classifyTaskModel(model).kind === 'specified');
}

function parseSample(value: unknown): ModelRunSample | undefined {
  if (!isRecord(value)) return undefined;
  const { runId, targetId, model, harness, passed, timestamp, costUsd, escalatedFromTargetId, jobId, attempt } = value;
  if (!isNonBlank(runId) || !isNonBlank(targetId) || !isNonBlank(timestamp) || typeof passed !== 'boolean') {
    return undefined;
  }
  if (!isOptionalCost(costUsd) || !isOptionalAttempt(attempt) || !isOptionalHarness(harness, model)) return undefined;
  if (!isOptionalString(model) || !isOptionalString(jobId) || !isOptionalString(escalatedFromTargetId)) return undefined;
  return {
    runId,
    targetId,
    ...(model === undefined ? {} : { model }),
    ...(harness === undefined ? {} : { harness }),
    passed,
    timestamp,
    ...(costUsd === undefined ? {} : { costUsd }),
    ...(escalatedFromTargetId === undefined ? {} : { escalatedFromTargetId }),
    ...(jobId === undefined ? {} : { jobId }),
    ...(attempt === undefined ? {} : { attempt }),
  };
}

function parseLine(line: string): ModelRunSample | undefined {
  try {
    return parseSample(JSON.parse(line));
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

export function economicsSamplesPath(cacheRoot: string, repoId?: string): string {
  if (repoId !== undefined && !repoIdPattern.test(repoId)) throw new Error(`Invalid repository ID: ${repoId}`);
  return join(cacheRoot, 'economics', `${repoId ?? 'global'}.jsonl`);
}

export interface EconomicsLockOptions {
  readonly acquire?: (lockDir: string, name: string) => Promise<LockHandle>;
  readonly platform?: NodeJS.Platform;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<unknown>;
}

function isDeniedLockListing(error: unknown, lockPath: string): boolean {
  return error instanceof Error && hasCode(error, 'EPERM', 'EACCES', 'EBUSY')
    && 'syscall' in error && error.syscall === 'scandir'
    && 'path' in error && typeof error.path === 'string' && resolve(error.path) === resolve(lockPath);
}

export async function acquireEconomicsLock(
  filePath: string,
  { acquire = acquireLock, platform = process.platform, now = Date.now, sleep = delay }: EconomicsLockOptions = {},
): Promise<LockHandle> {
  const lockDir = dirname(filePath);
  const name = basename(filePath);
  const deadline = now() + 5000;
  for (;;) {
    const epochBefore = readInProcessLockEpoch(lockDir, name);
    try {
      return await acquire(lockDir, name);
    } catch (error) {
      const held = error instanceof Error && error.message.startsWith(`Lock ${name} is held by PID `);
      const contended = held || (platform === 'win32' && isDeniedLockListing(error, `${filePath}.lock`));
      if (!contended || now() >= deadline) throw error;
      if (await waitForInProcessLockRelease(lockDir, name, epochBefore)) continue;
      await sleep(Math.min(deadline - now(), 15 + Math.floor(Math.random() * 25)));
    }
  }
}

async function appendValidatedSample(filePath: string, sample: ModelRunSample): Promise<void> {
  await ensureDir(dirname(filePath));
  try {
    const content = await readFile(filePath, 'utf8');
    if (content !== '' && !content.endsWith('\n')) await appendFile(filePath, '\n', 'utf8');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  await appendFile(filePath, `${JSON.stringify(sample)}\n`, 'utf8');
}

export async function appendModelRunSample(
  filePath: string, sample: ModelRunSample, lockOptions: EconomicsLockOptions = {},
): Promise<void> {
  const validated = parseSample(sample);
  if (!validated) throw new Error('Invalid model run sample');
  const lock = await acquireEconomicsLock(filePath, lockOptions);
  try {
    await appendValidatedSample(filePath, validated);
  } finally {
    await releaseLock(lock);
  }
}

export async function readModelRunSamples(filePath: string): Promise<readonly ModelRunSample[]> {
  let content: string;
  try {
    content = await readFile(filePath, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
    throw error;
  }
  return content
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map(parseLine)
    .filter((sample) => sample !== undefined);
}

export interface MeasuredCost {
  readonly runId: string;
  readonly jobId: string;
  readonly attempt: number;
  readonly costUsd: number;
}

export async function recordMeasuredCost(filePath: string, measured: MeasuredCost): Promise<'recorded' | 'unchanged'> {
  const { runId, jobId, attempt, costUsd } = measured;
  if (!Number.isFinite(costUsd) || costUsd < 0) throw new Error('Cost must be a finite nonnegative number');
  const lock = await acquireEconomicsLock(filePath);
  try {
    const matches = (await readModelRunSamples(filePath))
      .filter((sample) => sample.runId === runId && sample.jobId === jobId && sample.attempt === attempt);
    const facts = ({ targetId, passed, escalatedFromTargetId }: ModelRunSample) =>
      JSON.stringify([targetId, passed, escalatedFromTargetId]);
    const [model, ...otherModels] = new Set(matches.map((sample) => sample.model).filter(isNonBlank));
    const [harness, ...otherHarnesses] = new Set(matches.map((sample) => sample.harness).filter(isAgentHarness));
    if (new Set(matches.map(facts)).size > 1 || otherModels.length > 0 || otherHarnesses.length > 0) {
      throw new Error(`Run ${runId} job ${jobId} attempt ${attempt} is ambiguous: its rows disagree`);
    }
    if (matches.some((sample) => sample.costUsd !== undefined && sample.costUsd !== costUsd)) {
      throw new Error(`Run ${runId} job ${jobId} attempt ${attempt} already has a different cost`);
    }
    const [current] = latestPerRun(matches);
    if (!current) throw new Error(`No economics sample for run ${runId} job ${jobId} attempt ${attempt}`);
    if (current.costUsd === costUsd) return 'unchanged';
    await appendValidatedSample(filePath, {
      ...current,
      ...(model === undefined ? {} : { model }),
      ...(harness === undefined ? {} : { harness }),
      costUsd,
    });
    return 'recorded';
  } finally {
    await releaseLock(lock);
  }
}
