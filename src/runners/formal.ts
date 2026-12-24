import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { resolveCommandLaunch, type CommandLaunch } from '../core/agent-router.js';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import {
  execGit, tryDiffLooseRawEntries, tryIsLooseCommitAncestor, tryIsWorktreeCleanAtHead, tryListWorkingChangedFilesFast,
  tryResolveLooseCommit,
} from '../core/git.js';
import { discoverModelCatalog, isDangerousVerificationArg, matchCoveredPaths } from '../core/model-catalog.js';
import { isAbsentFromSystemPathDir } from '../core/path-lookup.js';
import type {
  FormalDriftStatus,
  FormalModelCatalogEntry,
  FormalModelGateOutcome,
  FormalModelPolicy,
  FormalMutantStatus,
  FormalSolverStatus,
  FormalWitnessStatus,
  ModelOrigin,
  ModelRequirementSelector,
  PackLayer,
  WithOrigin,
} from '../types.js';
import { withoutReceiptSigningKeys } from './generic.js';

export const DEFAULT_AUTOMATIC_MAX_STEPS = 10;
export const MIN_AUTOMATIC_MAX_STEPS = 1;
export const MAX_AUTOMATIC_MAX_STEPS = 50;
export const PER_CHILD_TIMEOUT_MS = 30_000;
export const TOTAL_CHECK_BUDGET_MS = 120_000;
export const PROBE_TIMEOUT_MS = 5_000;
export const MAX_OUTPUT_BYTES = 1024 * 1024;

export type LegacyFormalExecutor = (command: string, args: readonly string[], cwd: string) => Promise<{
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}>;

export type FormalExecOutcome =
  | { readonly kind: 'exit'; readonly exitCode: number; readonly stdout: string; readonly stderr: string; readonly truncated?: boolean }
  | { readonly kind: 'missing'; readonly detail: string }
  | { readonly kind: 'timeout'; readonly stdout: string; readonly stderr: string; readonly timeoutMs: number }
  | { readonly kind: 'signal'; readonly signal: string; readonly stdout: string; readonly stderr: string };

export type FormalTypedExecutor = (
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly timeoutMs: number;
    readonly maxOutputBytes: number;
  },
) => Promise<FormalExecOutcome>;

export interface QuintProbeResult {
  readonly available: boolean;
  readonly path?: string;
  readonly version?: string;
  readonly skippedLocal: readonly string[];
  readonly detail?: string;
}

export interface FormalSpecResult {
  readonly id: string;
  readonly file: string;
  readonly mutant: boolean;
  readonly command: string;
  readonly status: 'pass' | 'fail' | 'inconclusive' | 'drift';
  readonly durationMs: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly detail?: string;
  readonly driftedFiles?: readonly string[];
}

export type FormalRunReport = { readonly results: readonly FormalSpecResult[] } & (
  | { readonly status: 'pass' | 'fail' | 'drift' }
  | { readonly status: 'inconclusive' | 'error'; readonly detail: string }
);

export interface FormalGateRunOptions {
  readonly worktreeRoot: string;
  readonly baseSha: string;
  readonly changedPaths: readonly string[];
  readonly full?: boolean;
  readonly explicitFiles?: boolean;
  readonly repositoryModelDirs?: readonly string[];
  readonly packFormalDirs?: readonly {
    readonly dir: string;
    readonly packId?: string;
    readonly packScope?: PackLayer;
  }[];
  readonly requiredModelChecks?: readonly WithOrigin<ModelRequirementSelector>[];
  readonly env?: NodeJS.ProcessEnv;
  readonly quintBin?: string;
  readonly typedExecutor?: FormalTypedExecutor;
  readonly budgetMs?: number;
  readonly perChildTimeoutMs?: number;
}

export interface FormalGateRunResult {
  readonly status: 'pass' | 'fail' | 'error';
  readonly outcomes: readonly FormalModelGateOutcome[];
  readonly warnings: readonly string[];
  readonly invocations: number;
  readonly totalDurationMs: number;
}

const AUTOMATIC_FORBIDDEN_FLAGS = new Set([
  '--no-invariant',
  '--random-transitions',
  '--out',
  '--out-itf',
  '--backend-config',
  '--apalache-config',
  '--server-endpoint',
  '--temporal',
  '--observation',
  '--search-observations',
  '--inductive-invariant',
  '--n-traces',
]);

async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    const parent = dirname(path);
    if (parent === path || !(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      return resolve(path);
    }
    return join(await canonicalPath(parent), basename(path));
  }
}

function isInsideDir(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function sanitizeFormalEnv(env: NodeJS.ProcessEnv, scratchDir: string): NodeJS.ProcessEnv {
  const stripped = withoutReceiptSigningKeys(env);
  const cleaned: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(stripped)) {
    const normalized = process.platform === 'win32' ? key.toUpperCase() : key;
    if (
      normalized === 'NODE_OPTIONS'
      || normalized === 'SVEGA_VERIFIER_ID'
      || normalized === 'SVEGA_OWNER_ID'
      || normalized === 'NODE_TEST_CONTEXT'
    ) {
      continue;
    }
    cleaned[key] = value;
  }
  cleaned.TMPDIR = join(scratchDir, 'tmp');
  cleaned.XDG_CACHE_HOME = join(scratchDir, 'cache');
  return cleaned;
}

export function defaultFormalExecutor(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly timeoutMs: number;
    readonly maxOutputBytes: number;
  },
): Promise<FormalExecOutcome> {
  return new Promise<FormalExecOutcome>((resolveOutcome) => {
    let stdout = '';
    let stderr = '';
    let outBytes = 0;
    let errBytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;

    const finish = (outcome: FormalExecOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      resolveOutcome(outcome);
    };

    let launch: CommandLaunch;
    try {
      launch = resolveCommandLaunch(command, args, options.env, options.cwd);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      resolveOutcome({ kind: 'exit', exitCode: 127, stdout, stderr: reason });
      return;
    }

    const child = spawn(launch.command, [...launch.args], {
      cwd: options.cwd,
      env: options.env,
      ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      killTimer = setTimeout(() => {
        child.kill('SIGKILL');
      }, 1000);
    }, options.timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      if (outBytes < options.maxOutputBytes) {
        const remaining = options.maxOutputBytes - outBytes;
        const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
        stdout += slice.toString('utf8');
        outBytes += slice.length;
        if (chunk.length > remaining) truncated = true;
      } else {
        truncated = true;
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (errBytes < options.maxOutputBytes) {
        const remaining = options.maxOutputBytes - errBytes;
        const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
        stderr += slice.toString('utf8');
        errBytes += slice.length;
        if (chunk.length > remaining) truncated = true;
      } else {
        truncated = true;
      }
    });

    child.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        finish({ kind: 'missing', detail: 'Quint CLI was not found on PATH.' });
        return;
      }
      finish({ kind: 'exit', exitCode: error.code === 'EACCES' ? 126 : 127, stdout, stderr: error.message });
    });

    child.on('close', (code, signal) => {
      if (timedOut) {
        finish({ kind: 'timeout', stdout, stderr, timeoutMs: options.timeoutMs });
        return;
      }
      if (signal !== null) {
        finish({ kind: 'signal', signal, stdout, stderr });
        return;
      }
      finish({ kind: 'exit', exitCode: code ?? 1, stdout, stderr, ...(truncated ? { truncated: true } : {}) });
    });
  });
}

async function reserveLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', done);
  });
  const address = server.address();
  await new Promise<void>((done) => server.close(() => done()));
  if (address === null || typeof address === 'string') throw new Error('No TCP port was assigned.');
  return address.port;
}

function startsApalacheServer(args: readonly string[]): boolean {
  return args[0] === 'verify' && args.every((arg, index) => {
    if (arg === '--backend') return args[index + 1] === 'apalache';
    return !arg.startsWith('--backend=') || arg === '--backend=apalache';
  });
}

const isolatedFormalExecutor: FormalTypedExecutor = async (command, args, options) => {
  if (!startsApalacheServer(args)) return defaultFormalExecutor(command, args, options);
  let port: number;
  try {
    port = await reserveLoopbackPort();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { kind: 'missing', detail: `Could not reserve a local Apalache endpoint: ${reason}` };
  }
  return defaultFormalExecutor(command, [...args, '--server-endpoint', `localhost:${port}`], options);
};

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    const info = await stat(candidate);
    if (!info.isFile()) return false;
    if (process.platform !== 'win32') {
      await access(candidate, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

export async function resolveExternalQuint(options: {
  readonly worktreeRoot: string;
  readonly packDirs?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly quintBin?: string;
}): Promise<{ readonly binary?: string; readonly skippedLocal: readonly string[] }> {
  if (options.quintBin !== undefined && options.quintBin.trim() !== '') {
    return { binary: options.quintBin.trim(), skippedLocal: [] };
  }

  const forbiddenRoots = await Promise.all([
    canonicalPath(resolve(options.worktreeRoot)),
    ...(options.packDirs ?? []).map((dir) => canonicalPath(resolve(dir))),
  ]);

  const skippedLocal = new Set<string>();
  const names = process.platform === 'win32' ? ['quint.cmd', 'quint.exe', 'quint'] : ['quint'];

  for (const forbidden of forbiddenRoots) {
    for (const name of names) {
      const localCandidate = join(forbidden, 'node_modules', '.bin', name);
      if (await isExecutableFile(localCandidate)) {
        skippedLocal.add(localCandidate);
      }
    }
  }

  const env = options.env ?? process.env;
  const rawPath = env.PATH ?? env.Path ?? '';
  const pathEntries = rawPath.split(delimiter);

  for (const rawEntry of pathEntries) {
    const entry = rawEntry.trim();
    if (!entry || !isAbsolute(entry)) continue;
    for (const name of names) {
      const candidate = join(entry, name);
      if (isAbsentFromSystemPathDir(entry, name) || !(await isExecutableFile(candidate))) continue;
      const entryReal = await canonicalPath(entry);
      const candidateReal = await canonicalPath(candidate);
      if (
        forbiddenRoots.some((root) => isInsideDir(root, entryReal) || isInsideDir(root, candidateReal))
      ) {
        skippedLocal.add(candidate);
        continue;
      }
      return { binary: candidate, skippedLocal: [...skippedLocal].sort() };
    }
  }

  return { skippedLocal: [...skippedLocal].sort() };
}

async function runInScratch<T>(
  worktreeRoot: string,
  env: NodeJS.ProcessEnv,
  fn: (scratchDir: string, sanitizedEnv: NodeJS.ProcessEnv) => Promise<T>,
): Promise<T> {
  const [root, cache] = await Promise.all([
    canonicalPath(resolve(worktreeRoot)),
    canonicalPath(resolve(resolveCacheRoot(env))),
  ]);
  if (isInsideDir(root, cache)) {
    throw new Error('Quint cache must be outside the worktree.');
  }
  await ensureDir(cache);
  const scratchDir = await mkdtemp(join(cache, 'quint-'));
  await Promise.all([ensureDir(join(scratchDir, 'tmp')), ensureDir(join(scratchDir, 'cache'))]);
  const sanitizedEnv = sanitizeFormalEnv(env, scratchDir);
  try {
    return await fn(scratchDir, sanitizedEnv);
  } finally {
    await rm(scratchDir, { recursive: true, force: true });
  }
}

export async function probeQuintTool(options: {
  readonly worktreeRoot: string;
  readonly packDirs?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly quintBin?: string;
  readonly typedExecutor?: FormalTypedExecutor;
}): Promise<QuintProbeResult> {
  const env = options.env ?? process.env;
  const resolved = await resolveExternalQuint(options);
  if (resolved.binary === undefined) {
    const detail = resolved.skippedLocal.length > 0
      ? `Quint CLI was not found on external PATH (skipped unapproved local binary: ${resolved.skippedLocal.join(', ')}).`
      : 'Quint CLI was not found on PATH.';
    return { available: false, skippedLocal: resolved.skippedLocal, detail };
  }

  const executor = options.typedExecutor ?? defaultFormalExecutor;
  const outcome = await runInScratch(options.worktreeRoot, env, (scratchDir, sanitizedEnv) =>
    executor(resolved.binary ?? 'quint', ['--version'], {
      cwd: scratchDir,
      env: sanitizedEnv,
      timeoutMs: PROBE_TIMEOUT_MS,
      maxOutputBytes: 64 * 1024,
    }),
  );

  if (outcome.kind === 'missing') {
    return { available: false, path: resolved.binary, skippedLocal: resolved.skippedLocal, detail: outcome.detail };
  }
  if (outcome.kind === 'timeout') {
    return {
      available: false,
      path: resolved.binary,
      skippedLocal: resolved.skippedLocal,
      detail: `Quint --version timed out after ${outcome.timeoutMs} ms.`,
    };
  }
  if (outcome.kind === 'signal') {
    return {
      available: false,
      path: resolved.binary,
      skippedLocal: resolved.skippedLocal,
      detail: `Quint --version terminated by signal ${outcome.signal}.`,
    };
  }
  if (outcome.exitCode !== 0) {
    const text = stripVTControlCharacters([outcome.stderr.trim(), outcome.stdout.trim()].filter(Boolean).join('\n'));
    return {
      available: false,
      path: resolved.binary,
      skippedLocal: resolved.skippedLocal,
      detail: text || `Quint --version exited with code ${outcome.exitCode}.`,
    };
  }

  const rawVersion = stripVTControlCharacters([outcome.stdout.trim(), outcome.stderr.trim()].filter(Boolean).join(' '));
  const versionMatch = /\b(\d+\.\d+\.\d+(?:[-+][^\s]+)?)\b/.exec(rawVersion);
  const version = versionMatch?.[1] ?? (rawVersion || undefined);
  return {
    available: true,
    path: resolved.binary,
    ...(version === undefined ? {} : { version }),
    skippedLocal: resolved.skippedLocal,
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractInvariantFromArgs(args: readonly string[]): { readonly invariant?: string; readonly error?: string } {
  const invariants: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === undefined) continue;
    if (isDangerousVerificationArg(token)) {
      return { error: `Disallowed verification flag "${token}".` };
    }
    if (token === '--invariant' || token === '--invariants') {
      const next = args[i + 1];
      if (next === undefined || next.startsWith('-') || !next.trim()) {
        return { error: `Flag "${token}" requires an invariant name.` };
      }
      i += 1;
      if (token === '--invariants' && next.includes(',')) {
        return { error: 'Multiple invariants in --invariants are not supported for automatic verification.' };
      }
      invariants.push(next.trim());
    } else if (token.startsWith('--invariant=') || token.startsWith('--invariants=')) {
      const value = token.slice(token.indexOf('=') + 1).trim();
      if (!value) return { error: `Flag "${token}" requires an invariant name.` };
      if (token.startsWith('--invariants=') && value.includes(',')) {
        return { error: 'Multiple invariants in --invariants are not supported for automatic verification.' };
      }
      invariants.push(value);
    }
  }
  const unique = [...new Set(invariants)];
  if (unique.length > 1) {
    return { error: `Conflicting invariants specified: ${unique.join(', ')}.` };
  }
  return unique[0] === undefined ? {} : { invariant: unique[0] };
}

function resolveAutomaticConfig(entry: FormalModelCatalogEntry): {
  readonly ok: true;
  readonly invariant: string;
  readonly maxSteps: number;
  readonly args: readonly string[];
} | {
  readonly ok: false;
  readonly error: string;
} {
  for (const arg of entry.args) {
    const flagName = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
    if (isDangerousVerificationArg(arg) || AUTOMATIC_FORBIDDEN_FLAGS.has(flagName)) {
      return { ok: false, error: `Unsupported or disallowed argument "${arg}" for automatic verification.` };
    }
  }

  const fromArgs = extractInvariantFromArgs(entry.args);
  if (fromArgs.error !== undefined) {
    return { ok: false, error: fromArgs.error };
  }
  if (entry.invariant !== undefined && fromArgs.invariant !== undefined && entry.invariant !== fromArgs.invariant) {
    return { ok: false, error: `Conflicting invariant "${entry.invariant}" vs "${fromArgs.invariant}".` };
  }
  const invariant = entry.invariant ?? fromArgs.invariant;
  if (invariant === undefined || !invariant.trim()) {
    return { ok: false, error: 'Missing named invariant for automatic verification.' };
  }

  let maxSteps = DEFAULT_AUTOMATIC_MAX_STEPS;
  if (entry.bounds !== undefined) {
    const parsed = Number(entry.bounds);
    if (!/^\d+$/.test(entry.bounds) || !Number.isSafeInteger(parsed) || parsed < MIN_AUTOMATIC_MAX_STEPS || parsed > MAX_AUTOMATIC_MAX_STEPS) {
      return {
        ok: false,
        error: `Automatic verification bounds must be between ${MIN_AUTOMATIC_MAX_STEPS} and ${MAX_AUTOMATIC_MAX_STEPS} (got "${entry.bounds}").`,
      };
    }
    maxSteps = parsed;
  }

  const verifyArgs: string[] = ['verify', entry.file, '--backend', 'apalache'];
  if (entry.main !== undefined) verifyArgs.push('--main', entry.main);
  if (entry.init !== undefined) verifyArgs.push('--init', entry.init);
  if (entry.step !== undefined) verifyArgs.push('--step', entry.step);
  verifyArgs.push('--invariant', invariant, '--max-steps', String(maxSteps));
  return { ok: true, invariant, maxSteps, args: verifyArgs };
}

function resolveManualInvariant(entry: FormalModelCatalogEntry): { readonly invariant?: string; readonly error?: string } {
  const fromArgs = extractInvariantFromArgs(entry.args);
  if (fromArgs.error !== undefined) return { error: fromArgs.error };
  if (entry.invariant !== undefined && fromArgs.invariant !== undefined && entry.invariant !== fromArgs.invariant) {
    return { error: `Conflicting invariant "${entry.invariant}" vs "${fromArgs.invariant}".` };
  }
  const invariant = entry.invariant ?? fromArgs.invariant;
  return invariant === undefined ? {} : { invariant };
}

function buildManualVerifyArgs(entry: FormalModelCatalogEntry): readonly string[] {
  const args: string[] = [];
  if (entry.main !== undefined) args.push('--main', entry.main);
  if (entry.init !== undefined) args.push('--init', entry.init);
  if (entry.step !== undefined) args.push('--step', entry.step);
  if (entry.invariant !== undefined) args.push('--invariant', entry.invariant);
  if (entry.bounds !== undefined) args.push('--max-steps', entry.bounds);
  args.push(...entry.args);
  return args;
}

function formatCollisionError(id: string, matches: readonly FormalModelCatalogEntry[]): string {
  const lines = [`Ambiguous Quint spec ${id} matches ${matches.length} models across origins:`];
  for (const match of matches) {
    const originLabel = match.origin.source === 'pack'
      ? `pack:${match.origin.packId ?? 'external'}`
      : 'repository';
    lines.push(`  - ${originLabel} (${match.file}) -> svega check-model --dir ${match.origin.root} --spec ${id}`);
  }
  return lines.join('\n');
}

const nameDiff = ['-c', 'diff.autoRefreshIndex=false', 'diff', '--name-only', '--no-renames', '--no-ext-diff', '-z'];

async function workingFiles(root: string): Promise<string[]> {
  if (await tryIsWorktreeCleanAtHead(root) === true) return [];
  const fast = await tryListWorkingChangedFilesFast(root);
  if (fast !== undefined) return fast;
  const outputs = await Promise.all([
    execGit(root, [...nameDiff, '--cached', 'HEAD', '--']).catch(() => ''),
    execGit(root, [...nameDiff, '--']).catch(() => ''),
    execGit(root, ['ls-files', '--others', '--exclude-standard', '-z']).catch(() => ''),
  ]);
  return outputs.flatMap((output) => output.split('\0').filter(Boolean));
}

async function evaluateModelDrift(
  root: string,
  entry: FormalModelCatalogEntry,
  working: () => Promise<string[]>,
): Promise<{
  readonly driftStatus: FormalDriftStatus;
  readonly driftedFiles?: readonly string[];
  readonly detail?: string;
}> {
  if (entry.coveredFiles.length === 0) {
    return { driftStatus: 'unmapped' };
  }
  if (entry.syncedCommitSha === undefined) {
    return {
      driftStatus: 'unverifiable',
      detail: 'Missing syncedCommitSha anchor for covered files.',
    };
  }
  const sha = entry.syncedCommitSha;
  const covered = [...new Set(entry.coveredFiles.map((file) => relative(root, resolve(root, file)).split(sep).join('/')))].sort();
  const fastVerified = /^[a-f0-9]{4,64}$/i.test(sha)
    ? await tryResolveLooseCommit(root, sha.toLowerCase())
    : null;
  const verified = fastVerified !== undefined
    ? (fastVerified ?? undefined)
    : await execGit(root, ['rev-parse', '--verify', '--end-of-options', `${sha}^{commit}`])
      .then((resolved) => resolved.trim(), () => undefined);
  if (verified === undefined) {
    return {
      driftStatus: 'unverifiable',
      driftedFiles: covered,
      detail: `Could not verify synced commit ${sha}.`,
    };
  }
  const headSha = await tryResolveLooseCommit(root, 'HEAD');
  const fastAncestor = typeof headSha === 'string'
    ? await tryIsLooseCommitAncestor(root, verified, headSha)
    : undefined;
  const isAncestor = fastAncestor !== undefined
    ? fastAncestor
    : await execGit(root, ['merge-base', '--is-ancestor', verified, 'HEAD'])
      .then(() => true, () => false);
  if (!isAncestor) {
    return {
      driftStatus: 'unverifiable',
      driftedFiles: covered,
      detail: `Synced commit ${sha} is not an ancestor of HEAD.`,
    };
  }
  const fastCommitted = typeof headSha === 'string'
    ? await tryDiffLooseRawEntries(root, verified, headSha)
    : undefined;
  const [committedPaths, pending] = await Promise.all([
    fastCommitted !== undefined
      ? Promise.resolve(fastCommitted.map((item) => item.path))
      : execGit(root, [...nameDiff, `${verified}..HEAD`, '--']).then((out) => out.split('\0').filter(Boolean), () => []),
    working(),
  ]);
  const driftedFiles = [...new Set([...committedPaths, ...pending])]
    .filter((file) => covered.some((path) => file === path || file.startsWith(`${path}/`)))
    .sort();
  if (driftedFiles.length > 0) {
    const noun = driftedFiles.length === 1 ? 'covered file' : 'covered files';
    return {
      driftStatus: 'drift',
      driftedFiles,
      detail: `${driftedFiles.length} ${noun} changed since ${sha}.`,
    };
  }
  return { driftStatus: 'current' };
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

const APALACHE_WARMUP_HINT = 'First run may be downloading the Apalache backend; run `quint verify` once directly to warm the cache.';

function classifyPositiveOutcome(
  outcome: FormalExecOutcome,
  invariant: string,
  strictProofMarker: boolean,
): { readonly status: FormalSolverStatus; readonly detail?: string; readonly traceDigest?: string } {
  if (outcome.kind === 'missing') {
    return { status: 'inconclusive', detail: outcome.detail };
  }
  if (outcome.kind === 'timeout') {
    return {
      status: 'inconclusive',
      detail: `Quint verify timed out after ${outcome.timeoutMs} ms. ${APALACHE_WARMUP_HINT}`,
    };
  }
  if (outcome.kind === 'signal') {
    return { status: 'inconclusive', detail: `Quint verify terminated by signal ${outcome.signal}.` };
  }
  const combined = stripVTControlCharacters([outcome.stderr.trim(), outcome.stdout.trim()].filter(Boolean).join('\n'));
  if (outcome.exitCode === 0) {
    if (strictProofMarker && !(/^\[ok\]/m.test(combined) || /No violation found/i.test(combined))) {
      return {
        status: 'inconclusive',
        detail: 'Quint exited 0 without a recognized verification proof marker.',
      };
    }
    return { status: 'pass' };
  }
  if (/^\[violation\]/m.test(combined)) {
    return {
      status: 'fail',
      detail: `Quint produced a counterexample for invariant ${invariant}.`,
      traceDigest: sha256Text(combined),
    };
  }
  return {
    status: 'inconclusive',
    detail: combined || `Quint exited with code ${outcome.exitCode}.`,
  };
}

function classifyMutantOutcome(
  outcome: FormalExecOutcome,
): { readonly status: FormalMutantStatus; readonly detail?: string } {
  if (outcome.kind === 'missing') {
    return { status: 'inconclusive', detail: outcome.detail };
  }
  if (outcome.kind === 'timeout') {
    return {
      status: 'inconclusive',
      detail: `Mutant verify timed out after ${outcome.timeoutMs} ms. ${APALACHE_WARMUP_HINT}`,
    };
  }
  if (outcome.kind === 'signal') {
    return { status: 'inconclusive', detail: `Mutant verify terminated by signal ${outcome.signal}.` };
  }
  const combined = stripVTControlCharacters([outcome.stderr.trim(), outcome.stdout.trim()].filter(Boolean).join('\n'));
  if (outcome.exitCode === 0) {
    return { status: 'fail', detail: 'Broken mutant survived verification (expected counterexample).' };
  }
  if (/^\[violation\]/m.test(combined)) {
    return { status: 'pass', detail: 'Mutant produced a counterexample.' };
  }
  return {
    status: 'inconclusive',
    detail: combined || `Mutant check exited with code ${outcome.exitCode} without a counterexample.`,
  };
}

function classifyWitnessOutcome(
  outcome: FormalExecOutcome,
  witnessTest: string,
): { readonly status: FormalWitnessStatus; readonly detail?: string } {
  if (outcome.kind === 'missing') {
    return { status: 'inconclusive', detail: outcome.detail };
  }
  if (outcome.kind === 'timeout') {
    return { status: 'inconclusive', detail: `Witness test ${witnessTest} timed out after ${outcome.timeoutMs} ms.` };
  }
  if (outcome.kind === 'signal') {
    return { status: 'inconclusive', detail: `Witness test ${witnessTest} terminated by signal ${outcome.signal}.` };
  }
  const combined = stripVTControlCharacters([outcome.stderr.trim(), outcome.stdout.trim()].filter(Boolean).join('\n'));
  if (outcome.exitCode === 0) {
    const zeroMatched = /\b0\s+(?:passing|tests?)\b/i.test(combined) || combined.trim() === '';
    const hasPassMarker = /\b[1-9]\d*\s+passing\b/i.test(combined) || /\bok\b/i.test(combined) || /\bpassed\b/i.test(combined);
    if (zeroMatched || !hasPassMarker) {
      return { status: 'inconclusive', detail: `Witness test ${witnessTest} did not report a passing test.` };
    }
    return { status: 'pass' };
  }
  if (/\b(?:failing|failed|violation|expect)\b/i.test(combined)) {
    return { status: 'fail', detail: `Witness test ${witnessTest} failed.` };
  }
  return {
    status: 'inconclusive',
    detail: combined || `Witness test ${witnessTest} exited with code ${outcome.exitCode}.`,
  };
}

function matchesRequiredSelector(
  entry: FormalModelCatalogEntry,
  req: WithOrigin<ModelRequirementSelector>,
): boolean {
  if (entry.origin.source !== req.source || entry.id !== req.id) return false;
  if (req.source === 'pack' && entry.origin.packId !== undefined && req.origin.packId !== entry.origin.packId) {
    return false;
  }
  return true;
}

function entryMatchesChangedPaths(
  entry: FormalModelCatalogEntry,
  changedPaths: readonly string[],
  worktreeReal: string,
): readonly string[] {
  const direct = matchCoveredPaths(entry, changedPaths, worktreeReal);
  if (entry.origin.source !== 'repository') return direct;
  const relRoot = relative(worktreeReal, entry.origin.root).split(sep).join('/');
  if (!relRoot || relRoot.startsWith('..') || isAbsolute(relRoot)) return direct;
  const extra: string[] = [];
  for (const changed of changedPaths) {
    if (
      (changed === `${relRoot}/manifest.json` || changed.startsWith(`${relRoot}/`))
      && (changed.endsWith('.qnt') || changed.endsWith('/manifest.json') || changed === `${relRoot}/manifest.json`)
    ) {
      extra.push(changed);
    }
  }
  return [...new Set([...direct, ...extra])].sort();
}

function evaluateBlockingAndSeverity(outcome: {
  readonly policy: FormalModelPolicy;
  readonly solverStatus: FormalSolverStatus;
  readonly mutantStatus: FormalMutantStatus;
  readonly witnessStatus: FormalWitnessStatus;
  readonly driftStatus: FormalDriftStatus;
}): { readonly blocking: boolean; readonly gateSeverity: 'pass' | 'fail' | 'error' } {
  const hasProvenFail = outcome.solverStatus === 'fail'
    || outcome.mutantStatus === 'fail'
    || outcome.witnessStatus === 'fail';
  if (hasProvenFail) {
    return { blocking: true, gateSeverity: 'fail' };
  }
  if (outcome.solverStatus === 'error') {
    return { blocking: true, gateSeverity: 'error' };
  }
  if (outcome.policy === 'required') {
    if (outcome.solverStatus !== 'pass') {
      return { blocking: true, gateSeverity: 'error' };
    }
    if (outcome.mutantStatus !== 'pass' || outcome.witnessStatus !== 'pass') {
      return { blocking: true, gateSeverity: 'error' };
    }
    if (outcome.driftStatus === 'drift') {
      return { blocking: true, gateSeverity: 'fail' };
    }
    if (outcome.driftStatus !== 'current') {
      return { blocking: true, gateSeverity: 'error' };
    }
  }
  return { blocking: false, gateSeverity: 'pass' };
}

function buildOutcomeDetailAndWarning(params: {
  readonly id: string;
  readonly policy: FormalModelPolicy;
  readonly blocking: boolean;
  readonly solverStatus: FormalSolverStatus;
  readonly solverDetail?: string;
  readonly mutantStatus: FormalMutantStatus;
  readonly mutantDetail?: string;
  readonly witnessStatus: FormalWitnessStatus;
  readonly witnessDetail?: string;
  readonly driftStatus: FormalDriftStatus;
  readonly driftDetail?: string;
}): { readonly detail?: string; readonly warning?: string } {
  const parts: string[] = [];
  if (params.solverStatus === 'fail' && params.solverDetail !== undefined) {
    parts.push(params.solverDetail);
  }
  if (params.mutantStatus === 'fail' && params.mutantDetail !== undefined) {
    parts.push(params.mutantDetail);
  }
  if (params.witnessStatus === 'fail' && params.witnessDetail !== undefined) {
    parts.push(params.witnessDetail);
  }
  if (params.driftStatus !== 'current' && params.driftDetail !== undefined) {
    parts.push(params.driftDetail);
  }
  if (params.solverStatus !== 'pass' && params.solverStatus !== 'fail' && params.solverDetail !== undefined) {
    parts.push(params.solverDetail);
  }
  if (params.mutantStatus === 'inconclusive' && params.mutantDetail !== undefined) {
    parts.push(params.mutantDetail);
  } else if (params.policy === 'required' && params.mutantStatus === 'not-run') {
    parts.push('Missing required sibling *.broken.qnt mutant.');
  }
  if (params.witnessStatus === 'inconclusive' && params.witnessDetail !== undefined) {
    parts.push(params.witnessDetail);
  } else if (params.policy === 'required' && params.witnessStatus === 'not-run') {
    parts.push('Missing required witnessTest declaration.');
  }

  const detail = parts.length > 0 ? parts.join(' ') : undefined;
  let warning: string | undefined;
  if (!params.blocking && (params.solverStatus !== 'pass' || params.driftStatus === 'drift' || params.driftStatus === 'unverifiable' || params.mutantStatus === 'inconclusive' || params.witnessStatus === 'inconclusive')) {
    const summary = detail ?? `solver=${params.solverStatus}, sync=${params.driftStatus}`;
    const doctorHint = params.solverDetail?.includes('not found') ? ' Run `svega doctor`.' : '';
    warning = `Model ${params.id} (${params.policy}): ${summary}${doctorHint}`;
  }
  return {
    ...(detail === undefined ? {} : { detail }),
    ...(warning === undefined ? {} : { warning }),
  };
}

export async function runFormalGateChecks(options: FormalGateRunOptions): Promise<FormalGateRunResult> {
  const startedAt = Date.now();
  const root = resolve(options.worktreeRoot);
  const worktreeReal = await canonicalPath(root);
  const env = options.env ?? process.env;
  const budgetMs = options.budgetMs ?? TOTAL_CHECK_BUDGET_MS;
  const perChildTimeoutMs = options.perChildTimeoutMs ?? PER_CHILD_TIMEOUT_MS;
  const deadline = startedAt + budgetMs;

  const catalog = discoverModelCatalog({
    worktreeRoot: root,
    repositoryModelDirs: options.repositoryModelDirs ?? [],
    packFormalDirs: options.packFormalDirs ?? [],
  });

  const requiredSelectors = options.requiredModelChecks ?? [];
  const outcomes: FormalModelGateOutcome[] = [];
  const warnings: string[] = [];
  let aggregateStatus: 'pass' | 'fail' | 'error' = 'pass';
  let invocations = 0;

  const promoteStatus = (severity: 'pass' | 'fail' | 'error'): void => {
    if (severity === 'error') aggregateStatus = 'error';
    else if (severity === 'fail' && aggregateStatus === 'pass') aggregateStatus = 'fail';
  };

  for (const req of requiredSelectors) {
    const matched = catalog.entries.filter((entry) => matchesRequiredSelector(entry, req));
    if (matched.length === 0) {
      const origin: ModelOrigin = {
        source: req.source,
        root: req.origin.packDir ?? root,
        ...(req.source === 'pack' ? { packId: req.origin.packId, packScope: req.origin.scope } : {}),
      };
      outcomes.push({
        id: req.id,
        origin,
        policy: 'required',
        blocking: true,
        solverStatus: 'error',
        mutantStatus: 'not-run',
        witnessStatus: 'not-run',
        driftStatus: 'unmapped',
        detail: `Required model check "${req.source}:${req.id}" was not found in the model catalog.`,
        durationMs: 0,
      });
      promoteStatus('error');
    }
  }

  const selected: { readonly entry: FormalModelCatalogEntry; readonly matchedPaths: readonly string[]; readonly policy: FormalModelPolicy }[] = [];
  const selectAllMapped = options.full === true && options.explicitFiles !== true;

  for (const entry of catalog.entries) {
    const isRequired = requiredSelectors.some((req) => matchesRequiredSelector(entry, req));
    const policy: FormalModelPolicy = isRequired ? 'required' : 'advisory';
    const matchedPaths = entryMatchesChangedPaths(entry, options.changedPaths, worktreeReal);
    if (selectAllMapped) {
      if (entry.coveredFiles.length > 0 || isRequired) {
        selected.push({ entry, matchedPaths, policy });
      }
    } else if (matchedPaths.length > 0) {
      selected.push({ entry, matchedPaths, policy });
    }
  }

  if (selected.length === 0) {
    return {
      status: aggregateStatus,
      outcomes,
      warnings,
      invocations: 0,
      totalDurationMs: Date.now() - startedAt,
    };
  }

  const packDirs = (options.packFormalDirs ?? []).map((pack) => pack.dir);
  const resolvedQuint = await resolveExternalQuint({
    worktreeRoot: root,
    packDirs,
    env,
    ...(options.quintBin === undefined ? {} : { quintBin: options.quintBin }),
  });

  const executor = options.typedExecutor ?? isolatedFormalExecutor;
  let pendingFiles: Promise<string[]> | undefined;
  const getWorkingFiles = () => (pendingFiles ??= workingFiles(root));

  for (const item of selected) {
    const entryStart = Date.now();
    const { entry, matchedPaths, policy } = item;
    const drift = await evaluateModelDrift(root, entry, getWorkingFiles);

    const entryErrors = entry.diagnostics.filter((diag) => diag.severity === 'error');
    if (entryErrors.length > 0) {
      const solverDetail = entryErrors.map((diag) => diag.message).join(' ');
      const { blocking, gateSeverity } = evaluateBlockingAndSeverity({
        policy,
        solverStatus: policy === 'required' ? 'error' : 'inconclusive',
        mutantStatus: 'not-run',
        witnessStatus: 'not-run',
        driftStatus: drift.driftStatus,
      });
      const text = buildOutcomeDetailAndWarning({
        id: entry.id,
        policy,
        blocking,
        solverStatus: policy === 'required' ? 'error' : 'inconclusive',
        solverDetail,
        mutantStatus: 'not-run',
        witnessStatus: 'not-run',
        driftStatus: drift.driftStatus,
        ...(drift.detail === undefined ? {} : { driftDetail: drift.detail }),
      });
      outcomes.push({
        id: entry.id,
        origin: entry.origin,
        policy,
        blocking,
        solverStatus: policy === 'required' ? 'error' : 'inconclusive',
        mutantStatus: 'not-run',
        witnessStatus: 'not-run',
        driftStatus: drift.driftStatus,
        ...(entry.invariant === undefined ? {} : { invariant: entry.invariant }),
        ...(entry.bounds === undefined ? {} : { bounds: entry.bounds }),
        ...(entry.witnessTest === undefined ? {} : { witnessTest: entry.witnessTest }),
        ...(matchedPaths.length > 0 ? { matchedPaths } : {}),
        ...(drift.driftedFiles === undefined ? {} : { driftedFiles: drift.driftedFiles }),
        ...(text.detail === undefined ? {} : { detail: text.detail }),
        durationMs: Date.now() - entryStart,
      });
      if (text.warning !== undefined) warnings.push(text.warning);
      promoteStatus(gateSeverity);
      continue;
    }

    const config = resolveAutomaticConfig(entry);
    if (!config.ok) {
      const solverStatus: FormalSolverStatus = policy === 'required' ? 'error' : 'inconclusive';
      const { blocking, gateSeverity } = evaluateBlockingAndSeverity({
        policy,
        solverStatus,
        mutantStatus: 'not-run',
        witnessStatus: 'not-run',
        driftStatus: drift.driftStatus,
      });
      const text = buildOutcomeDetailAndWarning({
        id: entry.id,
        policy,
        blocking,
        solverStatus,
        solverDetail: config.error,
        mutantStatus: 'not-run',
        witnessStatus: 'not-run',
        driftStatus: drift.driftStatus,
        ...(drift.detail === undefined ? {} : { driftDetail: drift.detail }),
      });
      outcomes.push({
        id: entry.id,
        origin: entry.origin,
        policy,
        blocking,
        solverStatus,
        mutantStatus: 'not-run',
        witnessStatus: 'not-run',
        driftStatus: drift.driftStatus,
        ...(entry.invariant === undefined ? {} : { invariant: entry.invariant }),
        ...(entry.bounds === undefined ? {} : { bounds: entry.bounds }),
        ...(entry.witnessTest === undefined ? {} : { witnessTest: entry.witnessTest }),
        ...(matchedPaths.length > 0 ? { matchedPaths } : {}),
        ...(drift.driftedFiles === undefined ? {} : { driftedFiles: drift.driftedFiles }),
        ...(text.detail === undefined ? {} : { detail: text.detail }),
        durationMs: Date.now() - entryStart,
      });
      if (text.warning !== undefined) warnings.push(text.warning);
      promoteStatus(gateSeverity);
      continue;
    }

    if (resolvedQuint.binary === undefined) {
      const missingDetail = resolvedQuint.skippedLocal.length > 0
        ? `Quint did not run: Quint CLI was not found on external PATH (skipped unapproved local binary: ${resolvedQuint.skippedLocal.join(', ')}).`
        : 'Quint did not run: Quint CLI was not found on PATH.';
      const { blocking, gateSeverity } = evaluateBlockingAndSeverity({
        policy,
        solverStatus: 'inconclusive',
        mutantStatus: 'not-run',
        witnessStatus: 'not-run',
        driftStatus: drift.driftStatus,
      });
      const text = buildOutcomeDetailAndWarning({
        id: entry.id,
        policy,
        blocking,
        solverStatus: 'inconclusive',
        solverDetail: missingDetail,
        mutantStatus: 'not-run',
        witnessStatus: 'not-run',
        driftStatus: drift.driftStatus,
        ...(drift.detail === undefined ? {} : { driftDetail: drift.detail }),
      });
      outcomes.push({
        id: entry.id,
        origin: entry.origin,
        policy,
        blocking,
        solverStatus: 'inconclusive',
        mutantStatus: 'not-run',
        witnessStatus: 'not-run',
        driftStatus: drift.driftStatus,
        invariant: config.invariant,
        bounds: String(config.maxSteps),
        ...(entry.witnessTest === undefined ? {} : { witnessTest: entry.witnessTest }),
        ...(matchedPaths.length > 0 ? { matchedPaths } : {}),
        ...(drift.driftedFiles === undefined ? {} : { driftedFiles: drift.driftedFiles }),
        ...(text.detail === undefined ? {} : { detail: text.detail }),
        durationMs: Date.now() - entryStart,
      });
      if (text.warning !== undefined) warnings.push(text.warning);
      promoteStatus(gateSeverity);
      continue;
    }

    const remainingForPositive = deadline - Date.now();
    if (remainingForPositive <= 0) {
      const budgetDetail = `Formal verification time budget (${budgetMs} ms) exhausted.`;
      const { blocking, gateSeverity } = evaluateBlockingAndSeverity({
        policy,
        solverStatus: 'inconclusive',
        mutantStatus: 'not-run',
        witnessStatus: 'not-run',
        driftStatus: drift.driftStatus,
      });
      const text = buildOutcomeDetailAndWarning({
        id: entry.id,
        policy,
        blocking,
        solverStatus: 'inconclusive',
        solverDetail: budgetDetail,
        mutantStatus: 'not-run',
        witnessStatus: 'not-run',
        driftStatus: drift.driftStatus,
        ...(drift.detail === undefined ? {} : { driftDetail: drift.detail }),
      });
      outcomes.push({
        id: entry.id,
        origin: entry.origin,
        policy,
        blocking,
        solverStatus: 'inconclusive',
        mutantStatus: 'not-run',
        witnessStatus: 'not-run',
        driftStatus: drift.driftStatus,
        invariant: config.invariant,
        bounds: String(config.maxSteps),
        ...(entry.witnessTest === undefined ? {} : { witnessTest: entry.witnessTest }),
        ...(matchedPaths.length > 0 ? { matchedPaths } : {}),
        ...(drift.driftedFiles === undefined ? {} : { driftedFiles: drift.driftedFiles }),
        ...(text.detail === undefined ? {} : { detail: text.detail }),
        durationMs: Date.now() - entryStart,
      });
      if (text.warning !== undefined) warnings.push(text.warning);
      promoteStatus(gateSeverity);
      continue;
    }

    const binary = resolvedQuint.binary;
    const positiveExec = await runInScratch(root, env, (scratchDir, sanitizedEnv) => {
      invocations += 1;
      return executor(binary, config.args, {
        cwd: scratchDir,
        env: sanitizedEnv,
        timeoutMs: Math.min(perChildTimeoutMs, remainingForPositive),
        maxOutputBytes: MAX_OUTPUT_BYTES,
      });
    });
    const positive = classifyPositiveOutcome(positiveExec, config.invariant, true);

    let mutantStatus: FormalMutantStatus = 'not-run';
    let mutantDetail: string | undefined;
    if (entry.mutantFile !== undefined && positive.status === 'pass') {
      const remainingForMutant = deadline - Date.now();
      if (remainingForMutant <= 0) {
        mutantStatus = 'inconclusive';
        mutantDetail = `Formal verification time budget (${budgetMs} ms) exhausted before mutant check.`;
      } else {
        const mutantArgs = ['verify', entry.mutantFile, ...config.args.slice(2)];
        const mutantExec = await runInScratch(root, env, (scratchDir, sanitizedEnv) => {
          invocations += 1;
          return executor(binary, mutantArgs, {
            cwd: scratchDir,
            env: sanitizedEnv,
            timeoutMs: Math.min(perChildTimeoutMs, remainingForMutant),
            maxOutputBytes: MAX_OUTPUT_BYTES,
          });
        });
        const classified = classifyMutantOutcome(mutantExec);
        mutantStatus = classified.status;
        mutantDetail = classified.detail;
      }
    }

    let witnessStatus: FormalWitnessStatus = 'not-run';
    let witnessDetail: string | undefined;
    if (entry.witnessTest !== undefined && positive.status === 'pass') {
      const remainingForWitness = deadline - Date.now();
      if (remainingForWitness <= 0) {
        witnessStatus = 'inconclusive';
        witnessDetail = `Formal verification time budget (${budgetMs} ms) exhausted before witness test.`;
      } else {
        const witnessArgs = [
          'test',
          entry.file,
          '--backend',
          'typescript',
          '--match',
          `^${escapeRegExp(entry.witnessTest)}$`,
          '--max-samples',
          '1',
          '--seed',
          '0x1',
          ...(entry.main === undefined ? [] : ['--main', entry.main]),
        ];
        const witnessExec = await runInScratch(root, env, (scratchDir, sanitizedEnv) => {
          invocations += 1;
          return executor(binary, witnessArgs, {
            cwd: scratchDir,
            env: sanitizedEnv,
            timeoutMs: Math.min(perChildTimeoutMs, remainingForWitness),
            maxOutputBytes: MAX_OUTPUT_BYTES,
          });
        });
        const classified = classifyWitnessOutcome(witnessExec, entry.witnessTest);
        witnessStatus = classified.status;
        witnessDetail = classified.detail;
      }
    }

    const { blocking, gateSeverity } = evaluateBlockingAndSeverity({
      policy,
      solverStatus: positive.status,
      mutantStatus,
      witnessStatus,
      driftStatus: drift.driftStatus,
    });
    const text = buildOutcomeDetailAndWarning({
      id: entry.id,
      policy,
      blocking,
      solverStatus: positive.status,
      ...(positive.detail === undefined ? {} : { solverDetail: positive.detail }),
      mutantStatus,
      ...(mutantDetail === undefined ? {} : { mutantDetail }),
      witnessStatus,
      ...(witnessDetail === undefined ? {} : { witnessDetail }),
      driftStatus: drift.driftStatus,
      ...(drift.detail === undefined ? {} : { driftDetail: drift.detail }),
    });

    outcomes.push({
      id: entry.id,
      origin: entry.origin,
      policy,
      blocking,
      solverStatus: positive.status,
      mutantStatus,
      witnessStatus,
      driftStatus: drift.driftStatus,
      invariant: config.invariant,
      bounds: String(config.maxSteps),
      ...(entry.witnessTest === undefined ? {} : { witnessTest: entry.witnessTest }),
      ...(matchedPaths.length > 0 ? { matchedPaths } : {}),
      ...(drift.driftedFiles === undefined ? {} : { driftedFiles: drift.driftedFiles }),
      ...(text.detail === undefined ? {} : { detail: text.detail }),
      ...(positive.traceDigest === undefined ? {} : { traceDigest: positive.traceDigest }),
      durationMs: Date.now() - entryStart,
    });
    if (text.warning !== undefined) warnings.push(text.warning);
    promoteStatus(gateSeverity);
  }

  return {
    status: aggregateStatus,
    outcomes,
    warnings,
    invocations,
    totalDurationMs: Date.now() - startedAt,
  };
}

function adaptLegacyExecutor(legacy: LegacyFormalExecutor, worktreeRoot: string): FormalTypedExecutor {
  return async (command, args) => {
    try {
      const result = await legacy(command, args, worktreeRoot);
      return { kind: 'exit', exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        return { kind: 'missing', detail: 'Quint CLI was not found on PATH.' };
      }
      throw error;
    }
  };
}

async function runManualSpec(
  id: string,
  file: string,
  verifyArgs: readonly string[],
  invariant: string,
  mutant: boolean,
  worktreeRoot: string,
  binary: string,
  env: NodeJS.ProcessEnv,
  executor: FormalTypedExecutor,
): Promise<FormalSpecResult> {
  const args = ['verify', file, ...verifyArgs];
  const command = [binary, ...args].join(' ');
  const start = Date.now();
  try {
    const outcome = await runInScratch(worktreeRoot, env, (scratchDir, sanitizedEnv) =>
      executor(binary, args, {
        cwd: scratchDir,
        env: sanitizedEnv,
        timeoutMs: PER_CHILD_TIMEOUT_MS,
        maxOutputBytes: MAX_OUTPUT_BYTES,
      }),
    );
    const stdout = outcome.kind === 'missing' ? '' : outcome.stdout;
    const stderr = outcome.kind === 'missing' ? '' : outcome.stderr;
    const classified = mutant
      ? classifyMutantOutcome(outcome)
      : classifyPositiveOutcome(outcome, invariant, false);
    const status: FormalSpecResult['status'] = classified.status === 'pass'
      ? 'pass'
      : classified.status === 'fail'
        ? 'fail'
        : 'inconclusive';
    return {
      id,
      file,
      mutant,
      command,
      status,
      durationMs: Date.now() - start,
      stdout,
      stderr,
      ...(classified.detail === undefined ? {} : { detail: classified.detail }),
    };
  } catch (error) {
    const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT';
    return {
      id,
      file,
      mutant,
      command,
      status: 'inconclusive',
      durationMs: Date.now() - start,
      stdout: '',
      stderr: '',
      detail: missing
        ? 'Quint CLI was not found on PATH.'
        : error instanceof Error ? error.message : String(error),
    };
  }
}

export async function runFormalChecks(options: {
  readonly worktreeRoot: string;
  readonly formalDirs?: readonly (string | { readonly dir: string })[];
  readonly explicitDirs?: readonly string[];
  readonly repositoryModelDirs?: readonly string[];
  readonly packFormalDirs?: readonly {
    readonly dir: string;
    readonly packId?: string;
    readonly packScope?: PackLayer;
  }[];
  readonly specId?: string;
  readonly all?: boolean;
  readonly verifyMutants?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly quintBin?: string;
  readonly executor?: LegacyFormalExecutor;
  readonly typedExecutor?: FormalTypedExecutor;
}): Promise<FormalRunReport> {
  const root = resolve(options.worktreeRoot);
  const env = options.env ?? process.env;
  try {
    const useUnionDiscovery = (options.explicitDirs === undefined || options.explicitDirs.length === 0)
      && (options.repositoryModelDirs !== undefined || options.packFormalDirs !== undefined);
    const catalog = useUnionDiscovery
      ? discoverModelCatalog({
        worktreeRoot: root,
        repositoryModelDirs: options.repositoryModelDirs ?? [],
        packFormalDirs: options.packFormalDirs ?? [],
      })
      : discoverModelCatalog({
        worktreeRoot: root,
        explicitDirs: options.explicitDirs !== undefined && options.explicitDirs.length > 0
          ? options.explicitDirs
          : (options.formalDirs ?? []).map((dir) => (typeof dir === 'string' ? dir : dir.dir)),
      });

    const catalogErrors = catalog.diagnostics.filter((diag) => diag.severity === 'error');
    if (catalogErrors.length > 0) {
      return {
        status: 'error',
        results: [],
        detail: catalogErrors.map((diag) => `${diag.path}: ${diag.message}`).join('\n'),
      };
    }

    const id = options.all ? undefined : options.specId;
    const selectedEntries = id === undefined
      ? catalog.entries
      : catalog.entries.filter((entry) => entry.id === id);
    if (id !== undefined && selectedEntries.length === 0) {
      return { status: 'error', results: [], detail: `Unknown Quint spec ${id}` };
    }
    if (id !== undefined && selectedEntries.length > 1) {
      return { status: 'error', results: [], detail: formatCollisionError(id, selectedEntries) };
    }
    if (selectedEntries.length === 0) {
      return { status: 'inconclusive', results: [], detail: 'No Quint models found.' };
    }

    const entryErrors = selectedEntries.flatMap((entry) =>
      entry.diagnostics.filter((diag) => diag.severity === 'error'),
    );
    if (entryErrors.length > 0) {
      return {
        status: 'error',
        results: [],
        detail: entryErrors.map((diag) => `${diag.path}: ${diag.message}`).join('\n'),
      };
    }

    const packDirs = (options.packFormalDirs ?? []).map((pack) => pack.dir);
    const resolvedQuint = await resolveExternalQuint({
      worktreeRoot: root,
      packDirs,
      env,
      ...(options.quintBin === undefined ? {} : { quintBin: options.quintBin }),
    });
    const binary = resolvedQuint.binary ?? (options.executor !== undefined || options.typedExecutor !== undefined ? 'quint' : undefined);
    const executor: FormalTypedExecutor = options.typedExecutor
      ?? (options.executor !== undefined ? adaptLegacyExecutor(options.executor, root) : isolatedFormalExecutor);

    const results: FormalSpecResult[] = [];
    let pending: Promise<string[]> | undefined;
    const getWorkingFiles = () => (pending ??= workingFiles(root));

    for (const entry of selectedEntries) {
      const inv = resolveManualInvariant(entry);
      if (inv.error !== undefined || inv.invariant === undefined) {
        results.push({
          id: entry.id,
          file: entry.file,
          mutant: false,
          command: '',
          status: 'inconclusive',
          durationMs: 0,
          stdout: '',
          stderr: '',
          detail: inv.error ?? `Model "${entry.id}" has no identifiable invariant; add "invariant" to manifest.json.`,
        });
        continue;
      }

      const drift = entry.coveredFiles.length > 0 && entry.syncedCommitSha !== undefined
        ? await evaluateModelDrift(root, entry, getWorkingFiles)
        : undefined;

      if (binary === undefined) {
        const missingDetail = resolvedQuint.skippedLocal.length > 0
          ? `Quint CLI was not found on external PATH (skipped unapproved local binary: ${resolvedQuint.skippedLocal.join(', ')}).`
          : 'Quint CLI was not found on PATH.';
        results.push({
          id: entry.id,
          file: entry.file,
          mutant: false,
          command: `quint verify ${entry.file}`,
          status: 'inconclusive',
          durationMs: 0,
          stdout: '',
          stderr: '',
          ...(drift?.driftedFiles === undefined ? {} : { driftedFiles: drift.driftedFiles }),
          detail: [missingDetail, drift?.detail].filter(Boolean).join('\n'),
        });
        continue;
      }

      const verifyArgs = buildManualVerifyArgs(entry);
      const result = await runManualSpec(entry.id, entry.file, verifyArgs, inv.invariant, false, root, binary, env, executor);
      if (drift !== undefined && (drift.driftStatus === 'drift' || drift.driftStatus === 'unverifiable')) {
        const mergedStatus: FormalSpecResult['status'] = result.status === 'fail'
          ? 'fail'
          : result.status === 'inconclusive'
            ? 'inconclusive'
            : 'drift';
        results.push({
          ...result,
          status: mergedStatus,
          ...(drift.driftedFiles === undefined ? {} : { driftedFiles: drift.driftedFiles }),
          detail: [result.detail, drift.detail].filter(Boolean).join('\n'),
        });
      } else {
        results.push(result);
      }

      if (options.verifyMutants) {
        if (entry.mutantFile === undefined) {
          results.push({
            id: entry.id,
            file: entry.file,
            mutant: true,
            command: '',
            status: 'inconclusive',
            durationMs: 0,
            stdout: '',
            stderr: '',
            detail: `Missing sibling broken mutant for "${entry.id}" (expected ${basename(entry.file, '.qnt')}.broken.qnt).`,
          });
        } else {
          results.push(
            await runManualSpec(entry.id, entry.mutantFile, verifyArgs, inv.invariant, true, root, binary, env, executor),
          );
        }
      }
    }

    if (results.some((result) => result.status === 'fail')) return { status: 'fail', results };
    if (results.some((result) => result.status === 'drift')) return { status: 'drift', results };
    if (results.some((result) => result.status === 'inconclusive')) {
      return { status: 'inconclusive', results, detail: 'A Quint verification was inconclusive.' };
    }
    return { status: 'pass', results };
  } catch (error) {
    return { status: 'error', results: [], detail: error instanceof Error ? error.message : String(error) };
  }
}

export function formatFormalReportText(report: FormalRunReport): string {
  const lines = [`Quint ${report.status}`];
  if ('detail' in report) lines.push(report.detail);
  for (const result of report.results) {
    lines.push(`${result.id} ${result.status} (${result.file})`);
    if (result.detail !== undefined) lines.push(result.detail);
    if (result.driftedFiles?.length) lines.push(`Drifted files ${result.driftedFiles.join(', ')}`);
  }
  return lines.join('\n');
}
