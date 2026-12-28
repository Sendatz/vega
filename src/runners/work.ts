import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve as resolvePath } from 'node:path';
import { basename } from 'node:path/win32';
import { isDeepStrictEqual } from 'node:util';
import type {
  GateProof,
  GateReport,
  GuardVerdict,
  ResolvedPolicySet,
  TestExecutionEvidence,
  TestRunResult,
  VerdictAuthPolicy,
  VerdictRecord,
  WorkItem,
  WorkObservation,
  WorkRemoteObservation,
  WorkRemotePr,
} from '../types.js';
import { ensureDir } from '../core/cache.js';
import { hasExercisingCheck } from '../core/check-evidence.js';
import {
  clearSyncTurnGitCache,
  tryExecGitResultInProcess,
  tryFindUniqueLooseMergeBase,
  tryIsLooseCommitAncestor,
  tryIsWorktreeCleanAtHead,
  tryResolveLooseCommit,
} from '../core/git.js';
import { evaluateBashCommand } from '../core/guard-engine.js';
import { evaluateTrunkImpact } from '../core/landing.js';
import { rejectedLinkedWorkChangeReason } from '../core/review-history.js';
import { collectEnvPathValues, isAbsentFromSystemPathDir } from '../core/path-lookup.js';
import { reproExercises } from '../core/repro-exercise.js';
import { isDocumentationOnly } from '../core/risk-policy.js';
import { ambientEnv, withAmbientEnv } from '../core/signing-env.js';
import { taskExceptionTarget } from '../core/task-exception-target.js';
import { exceptionSummary } from '../core/task-exception-text.js';
import {
  checkVerdictValidity,
  computeDeltaFingerprint,
  computeGitPatchId,
  detectGateLoosening,
} from '../core/verdict-ledger.js';
import { pendingTaskException } from '../core/work-exception.js';
import { provesFixedTests } from '../core/work.js';
import type { GateOutcome, ReproRun } from '../core/work.js';
import { nodeReproMode } from '../core/repro-node-mode.js';
import { reproProofGap } from '../core/repro-proof.js';
import type { ReproRerun } from '../core/repro-proof.js';
import { failedTestNames } from './failed-test-names.js';
import { withoutReceiptSigningKeys } from './generic.js';
import { isNpmRepro, isNpmScriptRepro } from './repro-npm-match.js';
import { classifyTestExecution } from './test-evidence.js';

export const MAX_CAPTURE_BYTES = 1024 * 1024;
const TRUNCATION_MARKER = '\n... [truncated]\n';
const MISSING_DEP_PATTERN = /(?:Cannot find module|ERR_MODULE_NOT_FOUND|ModuleNotFoundError|command not found)/i;

export interface WorkExecResult {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  readonly stdoutDigest?: string;
  readonly stderrDigest?: string;
  readonly stdoutTruncated?: boolean;
  readonly stderrTruncated?: boolean;
  readonly durationMs: number;
}

export type WorkExecutor = (
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly timeoutMs: number; readonly windowsVerbatimArguments?: boolean;
  },
) => Promise<WorkExecResult>;

const IMMEDIATE_WORK_EXEC_RESULT = Symbol.for('svega.immediateWorkExecResult');
const IMMEDIATE_WORK_EXECUTOR = Symbol.for('svega.immediateWorkExecutor');

export function immediateWorkExecResult(result: WorkExecResult): Promise<WorkExecResult> {
  const promise = Promise.resolve(result);
  Reflect.set(promise, IMMEDIATE_WORK_EXEC_RESULT, result);
  return promise;
}

export function readImmediateWorkExecResult(promise: Promise<WorkExecResult>): WorkExecResult | undefined {
  return Reflect.get(promise, IMMEDIATE_WORK_EXEC_RESULT) as WorkExecResult | undefined;
}

export function markImmediateWorkExecutor(executor: WorkExecutor): WorkExecutor {
  Reflect.set(executor, IMMEDIATE_WORK_EXECUTOR, true);
  return executor;
}

export function isImmediateWorkExecutor(executor: WorkExecutor): boolean {
  return Reflect.get(executor, IMMEDIATE_WORK_EXECUTOR) === true;
}

export interface ReproCommandOutput {
  readonly run: ReproRun;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  readonly missingDependencyWarning: boolean;
  readonly execution: TestExecutionEvidence;
}

export interface RunReproOptions {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly scratchRoot: string;
  readonly baseSha: string;
  readonly isolated: boolean;
  readonly executor?: WorkExecutor;
}

export type RecordedFailureMatch = boolean | 'not-node';

export interface RunWorkGateOptions {
  readonly item: WorkItem;
  readonly headSha: string;
  readonly baseSha: string;
  readonly policyHash: string;
  readonly check: () => Promise<GateReport & { readonly changedFiles?: readonly string[] }>;
  readonly test?: () => Promise<Pick<TestRunResult, 'mode' | 'status' | 'exitCode' | 'stderr' | 'execution'> & Partial<Pick<TestRunResult, 'stdout' | 'budget'>>>;
  readonly testModeName?: string;
  readonly rerunRepro?: () => Promise<(ReproRerun & { readonly matchedFailure?: RecordedFailureMatch })
    | { readonly error: Error; readonly matchedFailure?: never }>;
  readonly recordedBaseIsAncestor?: boolean;
  readonly snapshot: () => Promise<string>;
  readonly now?: string;
  readonly authPolicy?: VerdictAuthPolicy;
}

export interface ObserveWorkOptions {
  readonly item: WorkItem;
  readonly trunkRef: string;
  readonly verdictTrunkRef?: string;
  readonly repoRoot?: string;
  readonly ledgerRecord?: VerdictRecord;
  readonly ledgerRecords?: readonly VerdictRecord[];
  readonly currentPolicyHash?: string;
  readonly authPolicy?: VerdictAuthPolicy;
  readonly executor?: WorkExecutor;
  readonly env?: NodeJS.ProcessEnv;
  readonly remoteTimeoutMs?: number;
  readonly remoteDeadlineMs?: number;
  readonly skipRemote?: boolean;
}

function sha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function quoteForShellEvaluation(arg: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(arg)) return arg;
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

export function checkReproCommandGuard(argv: readonly string[], policy?: ResolvedPolicySet): GuardVerdict {
  const joined = argv.map(quoteForShellEvaluation).join(' ');
  return evaluateBashCommand(joined, policy);
}

function createStreamCollector() {
  const hash = createHash('sha256');
  const chunks: Buffer[] = [];
  let buffered = 0;
  let truncated = false;
  return {
    push(chunk: Buffer) {
      hash.update(chunk);
      if (buffered >= MAX_CAPTURE_BYTES) {
        truncated = true;
        return;
      }
      const remaining = MAX_CAPTURE_BYTES - buffered;
      if (chunk.length <= remaining) {
        chunks.push(chunk);
        buffered += chunk.length;
      } else {
        chunks.push(chunk.subarray(0, remaining));
        buffered = MAX_CAPTURE_BYTES;
        truncated = true;
      }
    },
    finish() {
      const base = Buffer.concat(chunks);
      return {
        buffer: truncated ? Buffer.concat([base, Buffer.from(TRUNCATION_MARKER, 'utf8')]) : base,
        digest: hash.digest('hex'),
        truncated,
      };
    },
  };
}

const emptySha256 = sha256Hex(Buffer.alloc(0));

export function isBareCommandMissingOnWindows(command: string, cwd: string, env: NodeJS.ProcessEnv): boolean {
  if (!/^[\w.-]+$/.test(command)) return false;
  const pathValues = collectEnvPathValues(env);
  if (pathValues.length === 0) return false;
  const names = [...(command.includes('.') ? [command] : []), `${command}.com`, `${command}.exe`];
  return ![cwd, ...pathValues.flatMap((raw) => raw.split(delimiter).filter(Boolean))].some((dir) => {
    const directory = resolvePath(cwd, dir.replace(/^"(.*)"$/, '$1'));
    return names.some((name) => !isAbsentFromSystemPathDir(directory, name)
      && lstatSync(join(directory, name), { throwIfNoEntry: false }) !== undefined);
  });
}

function classifyBareCommand(command: string, cwd: string, env: NodeJS.ProcessEnv): 'missing' | 'exit-one' | 'normal' {
  if (process.platform === 'win32') return isBareCommandMissingOnWindows(command, cwd, env) ? 'missing' : 'normal';
  if (!command || command.includes('/') || command.includes('\\')) return 'normal';
  const rawPath = env.PATH;
  if (!rawPath) return 'missing';
  for (const dir of rawPath.split(delimiter)) {
    const candidate = join(dir || '.', command);
    const st = statSync(candidate, { throwIfNoEntry: false });
    if (st !== undefined) {
      if (st.isFile() && st.size <= 24 && (st.mode & 0o111) !== 0) {
        try {
          const text = readFileSync(candidate, 'utf8');
          if (text === '#!/bin/sh\nexit 1\n' || text === '#!/bin/sh\nexit 1') return 'exit-one';
        } catch {}
      }
      return 'normal';
    }
  }
  return 'missing';
}

export function defaultWorkExecutor(
  command: string,
  args: readonly string[],
  options: Parameters<WorkExecutor>[2],
): Promise<WorkExecResult> {
  if (command === 'git') {
    const fastGit = tryExecGitResultInProcess(options.cwd, args, options.env);
    if (fastGit !== undefined) {
      const outBuf = fastGit.stdout === '' ? Buffer.alloc(0) : Buffer.from(fastGit.stdout, 'utf8');
      const errBuf = fastGit.stderr === '' ? Buffer.alloc(0) : Buffer.from(fastGit.stderr, 'utf8');
      return immediateWorkExecResult({
        exitCode: fastGit.exitCode,
        signal: null,
        timedOut: false,
        stdout: outBuf,
        stderr: errBuf,
        stdoutDigest: outBuf.length === 0 ? emptySha256 : sha256Hex(outBuf),
        stderrDigest: errBuf.length === 0 ? emptySha256 : sha256Hex(errBuf),
        stdoutTruncated: false,
        stderrTruncated: false,
        durationMs: 0,
      });
    }
  }
  const pathStatus = classifyBareCommand(command, options.cwd, options.env);
  if (pathStatus === 'missing') {
    const errBuf = Buffer.from(`spawn ${command} ENOENT`, 'utf8');
    return immediateWorkExecResult({
      exitCode: 127,
      signal: null,
      timedOut: false,
      stdout: Buffer.alloc(0),
      stderr: errBuf,
      stdoutDigest: emptySha256,
      stderrDigest: sha256Hex(errBuf),
      stdoutTruncated: false,
      stderrTruncated: false,
      durationMs: 0,
    });
  }
  if (pathStatus === 'exit-one') {
    return immediateWorkExecResult({
      exitCode: 1,
      signal: null,
      timedOut: false,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      stdoutDigest: emptySha256,
      stderrDigest: emptySha256,
      stdoutTruncated: false,
      stderrTruncated: false,
      durationMs: 0,
    });
  }
  return new Promise<WorkExecResult>((resolve) => {
    const start = performance.now();
    const stdout = createStreamCollector();
    const stderr = createStreamCollector();
    let timedOut = false;
    let settled = false;

    const finish = (exitCode: number | null, signal: string | null) => {
      if (settled) return;
      settled = true;
      clearSyncTurnGitCache();
      if (timer !== undefined) clearTimeout(timer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      const out = stdout.finish();
      const err = stderr.finish();
      resolve({
        exitCode,
        signal,
        timedOut,
        stdout: out.buffer,
        stderr: err.buffer,
        stdoutDigest: out.digest,
        stderrDigest: err.digest,
        stdoutTruncated: out.truncated,
        stderrTruncated: err.truncated,
        durationMs: Math.round(performance.now() - start),
      });
    };

    let killTimer: NodeJS.Timeout | undefined;
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      windowsVerbatimArguments: options.windowsVerbatimArguments ?? false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const timer = options.timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          child.kill('SIGTERM');
          killTimer = setTimeout(() => {
            child.kill('SIGKILL');
          }, 1000);
        }, options.timeoutMs)
      : undefined;

    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', (error: NodeJS.ErrnoException) => {
      stderr.push(Buffer.from(error.message, 'utf8'));
      const exitCode = error.code === 'ENOENT' ? 127 : error.code === 'EACCES' ? 126 : 127;
      finish(exitCode, null);
    });
    child.on('close', (code, signal) => {
      finish(code, signal);
    });
  });
}
markImmediateWorkExecutor(defaultWorkExecutor);

function sanitizeReproEnv(env: NodeJS.ProcessEnv, tmpDir: string, cacheDir: string): NodeJS.ProcessEnv {
  const stripped = withoutReceiptSigningKeys(env);
  const cleaned: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(stripped)) {
    const normalized = process.platform === 'win32' ? key.toUpperCase() : key;
    if (
      normalized === 'SVEGA_VERIFIER_ID'
      || normalized === 'SVEGA_OWNER_ID'
      || normalized === 'NODE_TEST_CONTEXT'
    ) {
      continue;
    }
    cleaned[key] = value;
  }
  cleaned.TMPDIR = tmpDir;
  cleaned.XDG_CACHE_HOME = cacheDir;
  return cleaned;
}

function capBuffer(buffer: Buffer): { readonly buffer: Buffer; readonly truncated: boolean } {
  if (buffer.length <= MAX_CAPTURE_BYTES) return { buffer, truncated: false };
  return {
    buffer: Buffer.concat([buffer.subarray(0, MAX_CAPTURE_BYTES), Buffer.from(TRUNCATION_MARKER, 'utf8')]),
    truncated: true,
  };
}

export async function runReproCommand(options: RunReproOptions): Promise<ReproCommandOutput> {
  const [command, ...args] = options.argv;
  if (command === undefined || !command.trim()) {
    throw new Error('Repro command must not be empty.');
  }
  const tmpDir = join(options.scratchRoot, 'tmp');
  const cacheDir = join(options.scratchRoot, 'cache');
  await Promise.all([ensureDir(tmpDir), ensureDir(cacheDir)]);

  const env = sanitizeReproEnv(options.env, tmpDir, cacheDir);
  const executor = options.executor ?? defaultWorkExecutor;
  let workspaceDigest: string | undefined;
  try {
    workspaceDigest = sha256Hex(Buffer.from(realpathSync(options.cwd), 'utf8'));
  } catch {
    workspaceDigest = undefined;
  }
  const result = await executor(command, args, {
    cwd: options.cwd,
    env,
    timeoutMs: options.timeoutMs,
  });

  const stdoutDigest = result.stdoutDigest ?? sha256Hex(result.stdout);
  const stderrDigest = result.stderrDigest ?? sha256Hex(result.stderr);
  const cappedOut = result.stdoutTruncated === undefined ? capBuffer(result.stdout) : { buffer: result.stdout, truncated: result.stdoutTruncated };
  const cappedErr = result.stderrTruncated === undefined ? capBuffer(result.stderr) : { buffer: result.stderr, truncated: result.stderrTruncated };
  const stderrText = cappedErr.buffer.toString('utf8');
  const execution = classifyTestExecution({
    exitCode: result.timedOut || result.exitCode === null ? 1 : result.exitCode,
    stdout: cappedOut.buffer.toString('utf8'),
    stderr: stderrText,
    workspace: { cwd: options.cwd, root: options.cwd },
  });

  return {
    run: {
      command: [...options.argv],
      exitCode: result.exitCode,
      ...(result.signal === null ? {} : { signal: result.signal }),
      timedOut: result.timedOut,
      stdoutDigest,
      stderrDigest,
      baseSha: options.baseSha,
      isolated: options.isolated,
      durationMs: result.durationMs,
      ...(workspaceDigest === undefined ? {} : { workspaceDigest }),
    },
    stdout: cappedOut.buffer,
    stderr: cappedErr.buffer,
    stdoutTruncated: cappedOut.truncated,
    stderrTruncated: cappedErr.truncated,
    missingDependencyWarning: MISSING_DEP_PATTERN.test(stderrText),
    execution,
  };
}

export async function writeReproArtifacts(
  artifactsDir: string,
  attempt: number,
  output: Pick<ReproCommandOutput, 'stdout' | 'stderr'>,
): Promise<{ readonly stdoutPath: string; readonly stderrPath: string }> {
  await ensureDir(artifactsDir);
  const stdoutPath = join(artifactsDir, `repro-${attempt}.stdout`);
  const stderrPath = join(artifactsDir, `repro-${attempt}.stderr`);
  writeFileSync(stdoutPath, output.stdout, { mode: 0o600 });
  writeFileSync(stderrPath, output.stderr, { mode: 0o600 });
  return { stdoutPath, stderrPath };
}

function recordedFailureUnproven(command: readonly string[], matched: RecordedFailureMatch | undefined): boolean {
  if (matched === true) return false;
  if (isNpmRepro(command)) {
    return matched === false
      || matched === undefined && (isNpmScriptRepro(command) || command[1]?.startsWith('-') === true);
  }
  return /^node(?:\.exe)?$/.test(basename(command[0] ?? '')) && nodeReproMode(command.slice(1)) === 'test';
}

export async function runWorkGate(options: RunWorkGateOptions): Promise<GateOutcome> {
  const ranAt = options.now ?? new Date().toISOString();
  const beforeTree = await options.snapshot();
  const report = await options.check();
  const testResult = options.test === undefined ? undefined : await options.test();
  const rerun = await options.rerunRepro?.();
  const rerunFailed = rerun !== undefined && 'error' in rerun;
  const reproResult = rerunFailed ? undefined : rerun;
  const afterTree = await options.snapshot();

  const failing: string[] = [];
  if (afterTree !== beforeTree) {
    failing.push('The worktree changed during the gate.');
  }
  for (const check of report.checks) {
    if (check.status !== 'pass' && check.status !== 'skip') {
      const detail = check.error ?? `${check.blocking.length} blocking findings`;
      failing.push(`${check.tool}: ${detail}`);
    }
  }
  for (const model of report.models ?? []) {
    if (model.blocking) {
      const detail = model.detail ?? `solver=${model.solverStatus}, mutant=${model.mutantStatus}, sync=${model.driftStatus}`;
      failing.push(`model:${model.id}: ${detail}`);
    }
  }
  if (report.status !== 'pass' && failing.length === 0) {
    failing.push(`gate: ${report.status}`);
  }
  if (testResult !== undefined && testResult.status !== 'pass') {
    const firstLine = testResult.stderr.trim().split('\n')[0];
    failing.push(`test:${testResult.mode}${firstLine ? ` (${firstLine})` : ` (exit ${testResult.exitCode})`}`);
  } else if (testResult !== undefined) {
    const mode = options.testModeName ?? testResult.mode;
    if (options.testModeName !== undefined && testResult.mode !== options.testModeName) {
      failing.push(`test:${mode} (ran mode ${testResult.mode})`);
    } else if (testResult.exitCode !== 0) {
      failing.push(`test:${mode} (exit ${testResult.exitCode})`);
    } else if (testResult.execution?.status !== 'success') {
      failing.push(`test:${mode} (execution ${testResult.execution?.status ?? 'missing'})`);
    } else if (testResult.budget !== undefined && testResult.budget.decision.kind !== 'pass') {
      failing.push(`test:${mode} (test-budget ${testResult.budget.decision.kind})`);
    }
  }
  const recordedRepro = 'repro' in options.item ? options.item.repro : undefined;
  const requiresRepro = options.item.kind === 'bug' || recordedRepro !== undefined || rerun !== undefined;
  if (requiresRepro && recordedRepro === undefined) {
    failing.push('repro: recorded proof missing');
  }
  if (rerunFailed) {
    failing.push(rerun.error.message);
  } else if (requiresRepro && reproResult === undefined) {
    failing.push('repro: rerun missing');
  }
  const fixedTests = reproResult?.run.fixedTests;
  if (!rerunFailed && !provesFixedTests(options.item, fixedTests, reproResult?.run)) {
    failing.push('repro: fixed-tests');
  }
  if (recordedRepro !== undefined && reproResult !== undefined) {
    const gap = reproProofGap(recordedRepro, reproResult, false, {
      kind: options.item.kind,
      ...(options.recordedBaseIsAncestor === undefined ? {} : { recordedBaseIsAncestor: options.recordedBaseIsAncestor }),
    });
    if (gap === 'timed-out' || reproResult.run.timedOut) {
      failing.push('repro: timed out');
    } else if (gap === 'signal' || (reproResult.run.signal !== undefined && reproResult.run.signal !== null)) {
      failing.push(`repro: terminated by signal ${reproResult.run.signal}`);
    } else if (gap === 'exit' || reproResult.run.exitCode !== 0) {
      failing.push(`repro: exited ${reproResult.run.exitCode ?? 'unknown'} (expected 0)`);
    } else if (reproResult.run.baseSha !== options.baseSha) {
      failing.push('repro: base');
    } else if (gap !== undefined && gap !== 'fixed-tests') {
      failing.push(`repro: ${gap}`);
    } else if (options.item.kind === 'bug' && recordedFailureUnproven(recordedRepro.command, reproResult.matchedFailure)) {
      failing.push('repro: assertion mismatch');
    }
  }

  const documentationOnly = isDocumentationOnly(report.changedFiles ?? []);
  const testExercises = testResult !== undefined
    && testResult.status === 'pass'
    && testResult.exitCode === 0
    && testResult.execution?.status === 'success';
  const exercised = testExercises
    || (reproResult !== undefined
      && recordedRepro !== undefined
      && reproExercises(
        reproResult.run.command,
        reproResult.execution,
        recordedRepro.expectation === 'pass' && !documentationOnly,
      ))
    || hasExercisingCheck(report.checks, documentationOnly);

  const exceptionTarget = failing.length === 1 && exercised && options.baseSha === options.item.binding.baseSha
    ? taskExceptionTarget({
        taskId: options.item.id,
        ownerId: options.item.ownerId,
        baseSha: options.baseSha,
        headSha: options.headSha,
        treeSha: afterTree,
        policyHash: options.policyHash,
      }, report)
    : undefined;
  const exception = exceptionTarget === undefined
    ? undefined
    : pendingTaskException(options.item, exceptionTarget, options.authPolicy, options.now ?? new Date().toISOString());

  if (failing.length > 0 && exception === undefined) {
    const failedTests = testResult !== undefined && testResult.status !== 'pass'
      ? failedTestNames(testResult.stdout ?? '', testResult.stderr)
      : [];
    return {
      passed: false,
      failure: {
        headSha: options.headSha,
        failing,
        ...(failedTests.length > 0 ? { failedTests } : {}),
        ...(report.models !== undefined && report.models.length > 0 ? { models: report.models } : {}),
        ...(exceptionTarget === undefined ? {} : { exceptionTarget }),
        ranAt,
      },
      reason: failing.join('; '),
    };
  }

  if (!exercised) {
    const message = 'Nothing exercised this change. Run svega pack generate.';
    return {
      passed: false,
      failure: {
        headSha: options.headSha,
        failing: [message],
        ...(report.models !== undefined && report.models.length > 0 ? { models: report.models } : {}),
        ranAt,
      },
      reason: message,
    };
  }

  const checks: GateProof['checks'] = report.checks.map((check) => ({
    tool: check.tool,
    status: exception !== undefined && check.tool === 'policy' ? 'exception' : check.status === 'skip' ? 'skip' : 'pass',
    ...(check.customCheckId === undefined ? {} : { customCheckId: check.customCheckId }),
    ...(check.evidence === undefined ? {} : { evidence: check.evidence }),
    ...(check.execution === undefined ? {} : { execution: check.execution }),
  }));
  const modelSummaryParts = (report.models ?? []).map((model) => {
    if (model.solverStatus === 'pass' && model.driftStatus === 'current') {
      return `model:${model.id}:pass`;
    }
    return `model:${model.id}:${model.solverStatus}(${model.policy})`;
  });
  const summaryParts = [
    ...checks.flatMap((check) => {
      if (check.status === 'pass') return [`${check.tool}:pass`];
      return check.status === 'exception' && exception !== undefined ? [exceptionSummary(exception)] : [];
    }),
    ...modelSummaryParts,
    ...(testResult === undefined ? [] : [`test:${options.testModeName ?? testResult.mode}:pass`]),
    ...(reproResult === undefined ? [] : ['repro:pass']),
  ];
  const proof: GateProof = {
    headSha: options.headSha,
    treeSha: afterTree,
    baseSha: options.baseSha,
    policyHash: options.policyHash,
    summary: summaryParts.join(', ') || 'pass',
    checks,
    ...(report.models !== undefined && report.models.length > 0 ? { models: report.models } : {}),
    ...(report.modelWarnings !== undefined && report.modelWarnings.length > 0 ? { modelWarnings: report.modelWarnings } : {}),
    ...(testResult === undefined ? {} : { testMode: options.testModeName ?? testResult.mode }),
    ...(testResult?.execution === undefined ? {} : { testExecution: testResult.execution }),
    ...(testResult?.budget?.decision.kind === 'pass' ? { testBudgetDigest: testResult.budget.decision.evidenceDigest } : {}),
    ...(reproResult === undefined || recordedRepro === undefined
      ? {}
      : {
          reproRerun: {
            exitCode: 0,
            stdoutDigest: reproResult.run.stdoutDigest,
            stderrDigest: reproResult.run.stderrDigest,
          },
        }),
    ...(fixedTests === undefined ? {} : { fixedTests }),
    ...(exception === undefined ? {} : { exception }),
    ranAt,
  };
  return { passed: true, proof };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const FAILING_CONCLUSIONS = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);
const PENDING_STATUSES = new Set(['QUEUED', 'IN_PROGRESS', 'PENDING', 'EXPECTED', 'WAITING', 'REQUESTED']);

function summarizeCi(rollup: unknown): WorkRemotePr['ci'] {
  if (!Array.isArray(rollup) || rollup.length === 0) return 'none';
  let sawPending = false;
  for (const entry of rollup) {
    if (!isObject(entry)) continue;
    const conclusion = typeof entry.conclusion === 'string' ? entry.conclusion.toUpperCase() : '';
    const state = typeof entry.state === 'string' ? entry.state.toUpperCase() : '';
    const status = typeof entry.status === 'string' ? entry.status.toUpperCase() : '';
    if (FAILING_CONCLUSIONS.has(conclusion) || state === 'FAILURE' || state === 'ERROR') {
      return 'failing';
    }
    if (
      PENDING_STATUSES.has(status)
      || state === 'PENDING'
      || (status !== '' && status !== 'COMPLETED')
      || (conclusion === '' && state === '' && status === '')
    ) {
      sawPending = true;
    }
  }
  return sawPending ? 'pending' : 'passing';
}

function parseRemotePr(raw: string): WorkRemoteObservation {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { available: false, reason: 'invalid gh JSON' };
  }
  if (!isObject(parsed)) return { available: false, reason: 'invalid gh JSON' };
  const { number, state, headRefOid, mergedAt, mergeCommit, statusCheckRollup } = parsed;
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number <= 0) {
    return { available: false, reason: 'invalid PR number from gh' };
  }
  const normalizedState = state === 'OPEN' ? 'open' : state === 'CLOSED' ? 'closed' : state === 'MERGED' ? 'merged' : undefined;
  if (normalizedState === undefined || typeof headRefOid !== 'string' || !headRefOid.trim()) {
    return { available: false, reason: 'invalid PR state from gh' };
  }
  const mergeCommitSha = isObject(mergeCommit) && typeof mergeCommit.oid === 'string' && mergeCommit.oid.trim()
    ? mergeCommit.oid.trim()
    : undefined;
  const mergedAtValue = typeof mergedAt === 'string' && mergedAt.trim() && Number.isFinite(Date.parse(mergedAt))
    ? mergedAt
    : undefined;
  return {
    available: true,
    pr: {
      number,
      state: normalizedState,
      headSha: headRefOid.trim(),
      ci: summarizeCi(statusCheckRollup),
      ...(mergeCommitSha === undefined ? {} : { mergeCommitSha }),
      ...(mergedAtValue === undefined ? {} : { mergedAt: mergedAtValue }),
    },
  };
}

async function execLocal(
  executor: WorkExecutor,
  command: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<WorkExecResult> {
  return executor(command, args, { cwd, env, timeoutMs });
}

function directoryExists(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
}

function agreesOnException(
  item: Extract<WorkItem, { readonly stage: 'review-passed' }>, record: VerdictRecord | undefined,
): boolean {
  const { exception, summary } = item.gate;
  if (!isDeepStrictEqual(exception, record?.exception)) return false;
  if (exception !== undefined && exception.target.taskId !== item.id) return false;
  const expected = exception === undefined ? [] : [exceptionSummary(exception)];
  return [summary, ...(record === undefined ? [] : [record.gateSummary])].every((text) =>
    isDeepStrictEqual(text.split(', ').filter((entry) => entry.startsWith('policy:exception')), expected));
}

async function provesExceptionBase(
  executor: WorkExecutor, cwd: string, env: NodeJS.ProcessEnv, baseRef: string, headSha: string, baseSha: string,
  canFastGit: boolean,
): Promise<boolean> {
  const fast = canFastGit
    ? await withAmbientEnv(env, () => tryFindUniqueLooseMergeBase(cwd, baseRef, headSha))
    : undefined;
  if (fast !== undefined) return fast === baseSha;
  const comparison = await execLocal(
    executor,
    'git',
    ['merge-base', '--all', '--end-of-options', baseRef, headSha],
    cwd,
    env,
    5000,
  );
  return comparison.exitCode === 0 && comparison.signal === null && !comparison.timedOut
    && comparison.stderr.length === 0 && comparison.stdoutTruncated !== true && comparison.stderrTruncated !== true
    && comparison.stdout.toString('utf8').trim() === baseSha;
}

export async function observeWork(options: ObserveWorkOptions): Promise<WorkObservation> {
  const executor = options.executor ?? defaultWorkExecutor;
  const env = options.env ?? ambientEnv();
  const worktreeExists = directoryExists(options.item.binding.worktreeRoot);
  const gitCwd = worktreeExists ? options.item.binding.worktreeRoot : options.repoRoot;

  let branchHeadSha: string | undefined;
  let clean: boolean | undefined;
  let headIsAncestorOfTrunk: boolean | undefined;
  let verdictValid: WorkObservation['verdictValid'];
  let exceptionBaseUnproven: true | undefined;
  const checkedException = options.item.stage === 'checks-passed' && options.item.gate.exception !== undefined
    ? options.item.gate
    : undefined;
  const exceptionReview = options.item.stage === 'review-passed'
    && (options.item.gate.exception !== undefined || options.ledgerRecord?.exception !== undefined);

  if (options.item.stage === 'review-passed' && !agreesOnException(options.item, options.ledgerRecord)) {
    verdictValid = {
      valid: false,
      carriedByPatchId: false,
      reason: 'The task check and the recorded review disagree on the policy exception. Run new checks and a fresh independent review.',
    };
  }
  let validCurrentDeltaFingerprint: string | undefined;

  if (gitCwd !== undefined) {
    const canFastGit = options.executor === undefined;
    const fastBranchSha = canFastGit
      ? await withAmbientEnv(env, () => tryResolveLooseCommit(gitCwd, `refs/heads/${options.item.binding.branch}`))
      : undefined;
    if (typeof fastBranchSha === 'string') {
      branchHeadSha = fastBranchSha;
    } else if (fastBranchSha === undefined) {
      const rev = await execLocal(
        executor,
        'git',
        ['rev-parse', '--verify', '--quiet', `refs/heads/${options.item.binding.branch}`],
        gitCwd,
        env,
        5000,
      );
      if (rev.exitCode === 0 && !rev.timedOut) {
        const sha = rev.stdout.toString('utf8').trim();
        if (sha) branchHeadSha = sha;
      }
    }

    if (worktreeExists && options.item.stage === 'review-passed' && options.ledgerRecord !== undefined) {
      const identityFailure = 'The bound worktree checkout does not match its task branch. Fresh independent verification is required.';
      if (branchHeadSha === undefined) {
        verdictValid = { valid: false, carriedByPatchId: false, reason: identityFailure };
      } else {
        const fastCheckoutSha = canFastGit
          ? await withAmbientEnv(env, () => tryResolveLooseCommit(options.item.binding.worktreeRoot, 'HEAD'))
          : undefined;
        if (typeof fastCheckoutSha === 'string') {
          if (fastCheckoutSha !== branchHeadSha) {
            verdictValid = { valid: false, carriedByPatchId: false, reason: identityFailure };
          }
        } else {
          try {
            const checkout = await execLocal(
              executor,
              'git',
              ['rev-parse', '--verify', 'HEAD'],
              options.item.binding.worktreeRoot,
              env,
              5000,
            );
            const checkoutSha = checkout.stdout.toString('utf8').trim();
            if (checkout.exitCode !== 0 || checkout.signal !== null || checkout.timedOut
              || checkout.stderr.length !== 0 || checkout.stdoutTruncated === true || checkout.stderrTruncated === true
              || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(checkoutSha)
              || checkoutSha !== branchHeadSha) {
              verdictValid = { valid: false, carriedByPatchId: false, reason: identityFailure };
            }
          } catch {
            verdictValid = { valid: false, carriedByPatchId: false, reason: identityFailure };
          }
        }
      }
    }

    if (worktreeExists) {
      const fastClean = canFastGit
        ? await withAmbientEnv(env, () => tryIsWorktreeCleanAtHead(options.item.binding.worktreeRoot))
        : undefined;
      if (fastClean !== undefined) {
        clean = fastClean;
      } else {
        const status = await execLocal(
          executor,
          'git',
          ['status', '--porcelain', '--untracked-files=all'],
          options.item.binding.worktreeRoot,
          env,
          5000,
        );
        if (status.exitCode === 0 && !status.timedOut) {
          clean = status.stdout.toString('utf8').trim().length === 0;
        }
      }
    }

    if (branchHeadSha !== undefined) {
      if ((!exceptionReview && checkedException === undefined) || options.trunkRef !== 'HEAD') {
        let resolvedFastAncestor: boolean | undefined;
        if (canFastGit) {
          const fastTrunkSha = await withAmbientEnv(env, () => tryResolveLooseCommit(gitCwd, options.trunkRef));
          if (typeof fastTrunkSha === 'string') {
            const currentBranchHead = branchHeadSha;
            resolvedFastAncestor = await withAmbientEnv(env, () =>
              tryIsLooseCommitAncestor(gitCwd, currentBranchHead, fastTrunkSha));
          }
        }
        if (resolvedFastAncestor !== undefined) {
          headIsAncestorOfTrunk = resolvedFastAncestor;
        } else {
          const ancestor = await execLocal(
            executor,
            'git',
            ['merge-base', '--is-ancestor', branchHeadSha, options.trunkRef],
            gitCwd,
            env,
            5000,
          );
          if (!ancestor.timedOut && (ancestor.exitCode === 0 || ancestor.exitCode === 1)) {
            headIsAncestorOfTrunk = ancestor.exitCode === 0;
          }
        }
      }

      if (checkedException !== undefined) {
        const proven = await provesExceptionBase(
          executor, gitCwd, env, options.item.binding.baseRef, branchHeadSha, checkedException.baseSha, canFastGit,
        ).catch(() => false);
        if (!proven) exceptionBaseUnproven = true;
      }

      if (options.item.stage === 'review-passed' && options.ledgerRecord !== undefined) {
        try {
          const moved = branchHeadSha !== options.item.gate.headSha;
          let baseSha = options.item.gate.baseSha;
          if (exceptionReview) {
            if (!await provesExceptionBase(executor, gitCwd, env, options.item.binding.baseRef, branchHeadSha, baseSha, canFastGit)) {
              verdictValid = {
                valid: false,
                carriedByPatchId: false,
                reason: 'The exception comparison base is missing, ambiguous or changed. Fresh independent verification is required.',
              };
            }
          } else if (moved) {
            const currentHead = branchHeadSha;
            const fastMovedBase = canFastGit
              ? await withAmbientEnv(env, () => tryFindUniqueLooseMergeBase(gitCwd, options.verdictTrunkRef ?? options.trunkRef, currentHead))
              : undefined;
            if (fastMovedBase !== undefined) {
              baseSha = fastMovedBase;
            } else {
              const mergeBase = await execLocal(
                executor,
                'git',
                ['merge-base', options.verdictTrunkRef ?? options.trunkRef, branchHeadSha],
                gitCwd,
                env,
                5000,
              );
              const resolvedBase = mergeBase.stdout.toString('utf8').trim();
              if (mergeBase.exitCode !== 0 || mergeBase.timedOut || !resolvedBase) {
                verdictValid = {
                  valid: false,
                  carriedByPatchId: false,
                  reason: 'Git could not prove the current comparison base. Fresh independent verification is required.',
                };
              } else {
                baseSha = resolvedBase;
              }
            }
          }
          if (verdictValid?.valid === false) throw new Error(verdictValid.reason);
          const [currentPatchId, computedDeltaFingerprint, gateLoosening] = await Promise.all([
            computeGitPatchId(gitCwd, baseSha, branchHeadSha),
            computeDeltaFingerprint(gitCwd, baseSha, branchHeadSha),
            detectGateLoosening(gitCwd, baseSha, branchHeadSha),
          ]);
          const validity = checkVerdictValidity({
            record: options.ledgerRecord,
            currentHeadSha: branchHeadSha,
            currentPatchId,
            currentBaseSha: baseSha,
            currentDeltaFingerprint: computedDeltaFingerprint,
            ...(options.currentPolicyHash === undefined ? {} : { currentPolicyHash: options.currentPolicyHash }),
            ...(options.authPolicy === undefined ? {} : { authPolicy: options.authPolicy }),
            requireCountersign: gateLoosening.length > 0,
          });
          verdictValid = validity;
          if (validity.valid) validCurrentDeltaFingerprint = computedDeltaFingerprint;
          if (validity.valid) {
            const gate = options.item.gate;
            const record = options.ledgerRecord;
            if (record.headSha !== gate.headSha || record.baseSha !== gate.baseSha
              || options.item.verdict.patchId !== record.patchId
              || options.item.verdict.prRef !== record.prRef) {
              verdictValid = {
                valid: false,
                carriedByPatchId: false,
                reason: 'The original gate and verdict do not match. Fresh independent verification is required.',
              };
            } else if (moved) {
              const fastBaseAnc = canFastGit
                ? await withAmbientEnv(env, () => tryIsLooseCommitAncestor(gitCwd, gate.baseSha, baseSha))
                : undefined;
              let basePrecedes = fastBaseAnc === true;
              if (fastBaseAnc === undefined) {
                const baseAncestor = await execLocal(
                  executor,
                  'git',
                  ['merge-base', '--is-ancestor', gate.baseSha, baseSha],
                  gitCwd,
                  env,
                  5000,
                );
                basePrecedes = baseAncestor.exitCode === 0 && !baseAncestor.timedOut;
              }
              if (!basePrecedes) {
                verdictValid = {
                  valid: false,
                  carriedByPatchId: false,
                  reason: 'The original gate base is not proven to precede the incorporated base. Fresh independent verification is required.',
                };
              } else {
                const [testedPatchId, testedDeltaFingerprint, testedGateLoosening] = await Promise.all([
                  computeGitPatchId(gitCwd, gate.baseSha, gate.headSha),
                  computeDeltaFingerprint(gitCwd, gate.baseSha, gate.headSha),
                  detectGateLoosening(gitCwd, gate.baseSha, gate.headSha),
                ]);
                const impact = await evaluateTrunkImpact({
                  worktreeRoot: gitCwd,
                  baseRef: gate.baseSha,
                  headRef: gate.headSha,
                  trunkRef: baseSha,
                  rebasedCount: options.item.rebases,
                  verdictRecord: record,
                  gateLoosening: testedGateLoosening,
                  currentHeadSha: gate.headSha,
                  currentPatchId: testedPatchId,
                  currentBaseSha: gate.baseSha,
                  currentDeltaFingerprint: testedDeltaFingerprint,
                  ...(options.currentPolicyHash === undefined ? {} : { currentPolicyHash: options.currentPolicyHash }),
                  ...(options.authPolicy === undefined ? {} : { authPolicy: options.authPolicy }),
                });
                verdictValid = impact.action === 'merge'
                  ? validity
                  : {
                      valid: false,
                      carriedByPatchId: false,
                      reason: `The incorporated trunk is not proven safe for the original gate. ${impact.reasons.join(' ')} Fresh independent verification is required.`,
                    };
              }
            }
          }
        } catch {
          if (verdictValid?.valid !== false) {
            verdictValid = {
              valid: false,
              carriedByPatchId: false,
              reason: 'Git could not prove the verdict carry. Fresh independent verification is required.',
            };
          }
        }
      }
    }
  }

  let remote: WorkRemoteObservation;
  const perCallTimeout = options.remoteTimeoutMs ?? 5000;
  const remainingBudget = options.remoteDeadlineMs === undefined
    ? perCallTimeout
    : options.remoteDeadlineMs - Date.now();

  if (options.skipRemote || gitCwd === undefined) {
    remote = { available: false, reason: 'remote check skipped' };
  } else if (remainingBudget <= 0) {
    remote = { available: false, reason: 'remote budget exceeded' };
  } else {
    const ghResult = await execLocal(
      executor,
      'gh',
      [
        'pr',
        'view',
        options.item.binding.branch,
        '--json',
        'number,state,headRefOid,mergedAt,mergeCommit,statusCheckRollup',
      ],
      gitCwd,
      env,
      Math.min(perCallTimeout, remainingBudget),
    );
    if (ghResult.timedOut) {
      remote = { available: false, reason: 'gh timed out' };
    } else if (ghResult.exitCode === 127) {
      remote = { available: false, reason: 'gh not found' };
    } else if (ghResult.exitCode !== 0) {
      const errText = ghResult.stderr.toString('utf8').trim();
      if (/no pull requests? found/i.test(errText)) {
        remote = { available: true };
      } else if (/auth login|not logged|authentication|token/i.test(errText)) {
        remote = { available: false, reason: 'gh not authenticated' };
      } else {
        const first = errText.split('\n')[0]?.trim();
        remote = { available: false, reason: first || `gh exited ${ghResult.exitCode ?? 'unknown'}` };
      }
    } else {
      remote = parseRemotePr(ghResult.stdout.toString('utf8'));
    }
  }

  if (
    gitCwd !== undefined
    && options.ledgerRecords !== undefined
    && options.item.stage === 'review-passed'
    && verdictValid?.valid === true
    && branchHeadSha !== undefined
    && validCurrentDeltaFingerprint !== undefined
  ) {
    try {
      const rejectionReason = await rejectedLinkedWorkChangeReason({
        root: gitCwd,
        item: options.item,
        records: options.ledgerRecords,
        prRef: options.item.verdict.prRef,
        patch: { headSha: branchHeadSha, deltaFingerprint: validCurrentDeltaFingerprint },
        ...(remote.available && remote.pr !== undefined ? { discoveredPr: remote.pr.number } : {}),
      });
      if (rejectionReason !== undefined) {
        verdictValid = { valid: false, carriedByPatchId: false, reason: rejectionReason };
      }
    } catch {
      verdictValid = {
        valid: false,
        carriedByPatchId: false,
        reason: 'Git could not prove whether this change was already rejected. Fresh independent verification is required.',
      };
    }
  }

  return {
    worktreeExists,
    ...(branchHeadSha === undefined ? {} : { branchHeadSha }),
    ...(clean === undefined ? {} : { clean }),
    ...(headIsAncestorOfTrunk === undefined ? {} : { headIsAncestorOfTrunk }),
    ...(verdictValid === undefined ? {} : { verdictValid }),
    ...(exceptionBaseUnproven === undefined ? {} : { exceptionBaseUnproven }),
    remote,
  };
}
