import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { classifyTestExecution } from './test-evidence.js';

export interface MemoExecResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const sharedExecMemo = new Map<string, MemoExecResult>();
const inflightExecMemo = new Map<string, Promise<MemoExecResult>>();
const MAX_CONCURRENT_NODE_SPAWNS = Math.min(4, Math.max(2, Math.floor(availableParallelism() / 2)));
let activeSpawns = 0;
const spawnWaiters: (() => void)[] = [];

export async function mapBounded<T, R>(
  items: readonly T[],
  fn: (item: T) => Promise<R>,
  limit = MAX_CONCURRENT_NODE_SPAWNS,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      const item = items[idx];
      if (item !== undefined) out[idx] = await fn(item);
    }
  }));
  return out;
}

function acquireSpawnSlot(): Promise<void> {
  if (activeSpawns < MAX_CONCURRENT_NODE_SPAWNS) {
    activeSpawns += 1;
    return Promise.resolve();
  }
  return new Promise<void>((resolveSlot) => {
    spawnWaiters.push(() => {
      activeSpawns += 1;
      resolveSlot();
    });
  });
}

function releaseSpawnSlot(): void {
  activeSpawns -= 1;
  const next = spawnWaiters.shift();
  if (next !== undefined) next();
}

function spawnNodeCapture(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv): Promise<MemoExecResult> {
  return new Promise<MemoExecResult>((resolveDone, rejectDone) => {
    const child = spawn(process.execPath, [...args], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk));
    child.on('error', rejectDone);
    child.on('close', (code) => {
      resolveDone({
        status: code,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    });
  });
}

export async function execMemoNodeTest(
  flagArgs: readonly string[],
  fileArgs: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  expectedStatus = 0,
): Promise<MemoExecResult> {
  const fileSig = fileArgs.map((arg) => {
    try {
      return [arg, readFileSync(join(cwd, arg), 'utf8')];
    } catch {
      return [arg, null];
    }
  });
  const key = JSON.stringify([
    process.version,
    process.platform,
    process.arch,
    flagArgs,
    env.FORCE_COLOR ?? null,
    env.NO_COLOR ?? null,
    env.NODE_DISABLE_COLORS ?? null,
    fileSig,
  ]);
  const hit = sharedExecMemo.get(key);
  if (hit !== undefined) return hit;

  const memoDir = join(resolveCacheRoot(), 'node-test-fixture-memo-v1');
  const digest = createHash('sha256').update(key).digest('hex');
  const diskPath = join(memoDir, `${digest}.json`);
  if (existsSync(diskPath)) {
    try {
      const parsed = JSON.parse(readFileSync(diskPath, 'utf8')) as MemoExecResult;
      if (parsed.status === expectedStatus && typeof parsed.stdout === 'string' && typeof parsed.stderr === 'string') {
        sharedExecMemo.set(key, parsed);
        return parsed;
      }
    } catch {}
  }

  const inflight = inflightExecMemo.get(key);
  if (inflight !== undefined) return inflight;

  const pending = (async (): Promise<MemoExecResult> => {
    await acquireSpawnSlot();
    try {
      const saved = await spawnNodeCapture([...flagArgs, ...fileArgs], cwd, env);
      sharedExecMemo.set(key, saved);
      if (saved.status === expectedStatus) {
        try {
          mkdirSync(memoDir, { recursive: true });
          const tmp = join(memoDir, `${digest}.${randomUUID().slice(0, 8)}.tmp`);
          writeFileSync(tmp, JSON.stringify(saved));
          renameSync(tmp, diskPath);
        } catch {}
      }
      return saved;
    } finally {
      releaseSpawnSlot();
      inflightExecMemo.delete(key);
    }
  })();
  inflightExecMemo.set(key, pending);
  return pending;
}

export const cacheDirectory = async (context: TestContext): Promise<string> => {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const directory = mkdtempSync(join(cacheRoot, 'svega-test-evidence-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
};

export const tap = (counts: { tests: number; pass: number; fail?: number; skipped?: number; cancelled?: number; todo?: number }) => [
  'TAP version 13',
  ...(counts.pass > 0 ? [
    '# Subtest: behavioral case',
    'ok 1 - behavioral case',
    '  ---',
    '  duration_ms: 0.1',
    "  type: 'test'",
    '  ...',
  ] : []),
  '1..1',
  `# tests ${counts.tests}`,
  '# suites 0',
  `# pass ${counts.pass}`,
  `# fail ${counts.fail ?? 0}`,
  `# cancelled ${counts.cancelled ?? 0}`,
  `# skipped ${counts.skipped ?? 0}`,
  `# todo ${counts.todo ?? 0}`,
  '',
].join('\n');

export const point = (indent: string, result: string, type: 'suite' | 'test') => [
  `${indent}${result}`,
  `${indent}  ---`,
  `${indent}  duration_ms: 0.25`,
  `${indent}  type: '${type}'`,
  `${indent}  ...`,
];

export const totals = (marker: '#' | 'ℹ', tests: number, suites: number, pass: number, skipped: number) => [
  `${marker} tests ${tests}`,
  `${marker} suites ${suites}`,
  `${marker} pass ${pass}`,
  `${marker} fail 0`,
  `${marker} cancelled 0`,
  `${marker} skipped ${skipped}`,
  `${marker} todo 0`,
  `${marker} duration_ms 40.1`,
  '',
];

export const node22 = (...lines: readonly string[]) => classifyTestExecution({ exitCode: 0, stdout: lines.join('\n'), stderr: '' }).status;

export const specStatusWithFiles = async (context: TestContext, files: readonly string[], lines: readonly string[]) => {
  const root = await cacheDirectory(context);
  for (const file of files) writeFileSync(join(root, file), '');
  return classifyTestExecution({ exitCode: 0, stdout: lines.join('\n'), stderr: '', workspace: { cwd: root, root } }).status;
};

export const suiteFile = (name: string, child: string) =>
  `const { describe, it } = require('node:test'); describe(${JSON.stringify(name)}, () => { ${child} });`;

export const passingChild = "it('/health', () => {});";

export const skippedChild = "it.skip('pending', () => {});";

export const splitLoads = (count: number, printed: boolean) => Object.fromEntries(Array.from({ length: count }, (_, index) => [
  `load${index} (1ms)\n✔ end${index}`, printed && index === 0 ? "console.log('✔ printed (1ms)');" : '',
]));

export const assertions = (count: number) =>
  `const test = require('node:test'); for (let index = 0; index < ${count}; index += 1) test('real ' + index, () => {});`;

export const printedPoints = (count: number) => Array.from({ length: count }, (_, index) => `✔ printed ${index} (1ms)`);

export const oneTestReport = ['✔ real (1ms)', ...totals('ℹ', 1, 0, 1, 0)];

export const noisySpec = [...printedPoints(40), ...oneTestReport].join('\n');
