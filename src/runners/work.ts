import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { stat, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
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
import { isExercisingCheckEvidence } from '../core/check-evidence.js';
import { evaluateBashCommand } from '../core/guard-engine.js';
import { isDocumentationOnly } from '../core/risk-policy.js';
import {
  checkVerdictValidity,
  computeDeltaFingerprint,
  computeGitPatchId,
  detectGateLoosening,
} from '../core/verdict-ledger.js';
import type { GateOutcome, ReproRun } from '../core/work.js';
import { withoutReceiptSigningKeys } from './generic.js';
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
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly timeoutMs: number },
) => Promise<WorkExecResult>;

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

export interface RunWorkGateOptions {
  readonly item: WorkItem;
  readonly headSha: string;
  readonly baseSha: string;
  readonly policyHash: string;
  readonly check: () => Promise<GateReport>;
  readonly test?: () => Promise<Pick<TestRunResult, 'mode' | 'status' | 'execution' | 'exitCode' | 'stderr'>>;
  readonly testModeName?: string;
  readonly rerunRepro?: () => Promise<ReproRun & {
    readonly stdout?: Buffer;
    readonly stderr?: Buffer;
    readonly execution?: TestExecutionEvidence;
  }>;
  readonly snapshot: () => Promise<string>;
  readonly changedFiles?: () => Promise<readonly string[]>;
  readonly now?: string;
}

export interface ObserveWorkOptions {
  readonly item: WorkItem;
  readonly trunkRef: string;
  readonly repoRoot?: string;
  readonly ledgerRecord?: VerdictRecord;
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

export function defaultWorkExecutor(
  command: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly timeoutMs: number },
): Promise<WorkExecResult> {
  return new Promise<WorkExecResult>((resolve) => {
    const start = performance.now();
    const stdout = createStreamCollector();
    const stderr = createStreamCollector();
    let timedOut = false;
    let settled = false;

    const finish = (exitCode: number | null, signal: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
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
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      killTimer = setTimeout(() => {
        child.kill('SIGKILL');
      }, 1000);
    }, options.timeoutMs);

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
    exitCode: result.exitCode ?? 1,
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
  await Promise.all([
    writeFile(stdoutPath, output.stdout, { mode: 0o600 }),
    writeFile(stderrPath, output.stderr, { mode: 0o600 }),
  ]);
  return { stdoutPath, stderrPath };
}

type CommandKind = 'test' | 'syntax' | 'other';

function commandKind(argv: readonly string[]): CommandKind {
  const [first = '', ...args] = argv;
  const executable = basename(first);
  if (/^node(?:\.exe)?$/.test(executable)) {
    const end = args.findIndex((arg) => /^(?:--|-e|-p|--eval|--print)$|^[^-].*\.[cm]?[jt]sx?$/.test(arg));
    const flags = end === -1 ? args : args.slice(0, end);
    if (flags.includes('--check') || flags.includes('-c')) return 'syntax';
    return flags.includes('--test') ? 'test' : 'other';
  }
  const runsTests = /^(?:jest|vitest)$/.test(executable)
    || (/^(?:npm|pnpm|yarn|bun|npx|bunx)$/.test(executable)
      && args.some((arg) => /^(?:jest|vitest|t|test(?::.*)?)$/.test(arg)));
  return runsTests ? 'test' : 'other';
}

function reproExercises(
  run: ReproRun,
  stdout: string,
  stderr: string,
  needsReport: boolean,
  observed: TestExecutionEvidence | undefined,
): boolean {
  const kind = commandKind(run.command);
  if (kind === 'syntax') return false;
  const evidence = observed ?? classifyTestExecution({ exitCode: 0, stdout, stderr });
  if (evidence.status === 'success') return true;
  return !needsReport && kind === 'other' && evidence.status === 'unknown' && evidence.total === undefined;
}

export async function runWorkGate(options: RunWorkGateOptions): Promise<GateOutcome> {
  const ranAt = options.now ?? new Date().toISOString();
  const beforeTree = await options.snapshot();
  const report = await options.check();
  const testResult = options.test === undefined ? undefined : await options.test();
  const reproResult = options.rerunRepro === undefined ? undefined : await options.rerunRepro();
  const changedFiles = await options.changedFiles?.() ?? [];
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
  } else if (testResult !== undefined && testResult.execution.status !== 'success') {
    failing.push(`test:${testResult.mode} (no passing execution evidence: ${testResult.execution.status})`);
  }
  if (reproResult !== undefined) {
    if (reproResult.timedOut) {
      failing.push('repro: timed out');
    } else if (reproResult.signal !== undefined && reproResult.signal !== null) {
      failing.push(`repro: terminated by signal ${reproResult.signal}`);
    } else if (reproResult.exitCode !== 0) {
      failing.push(`repro: exited ${reproResult.exitCode ?? 'unknown'} (expected 0)`);
    }
  }

  if (failing.length > 0) {
    return {
      passed: false,
      failure: {
        headSha: options.headSha,
        failing,
        ...(report.models !== undefined && report.models.length > 0 ? { models: report.models } : {}),
        ranAt,
      },
      reason: failing.join('; '),
    };
  }

  const documentationOnly = isDocumentationOnly(changedFiles);
  const needsReport = 'repro' in options.item && options.item.repro.expectation === 'pass' && !documentationOnly;
  const validatedDocumentation = documentationOnly && report.checks.some((check) =>
    check.tool === 'custom' && check.evidence === 'static' && check.status === 'pass' && check.execution === 'success');
  const hasExercisingCheck =
    (testResult !== undefined && testResult.execution.status === 'success')
    || validatedDocumentation
    || (reproResult !== undefined
      && reproExercises(reproResult, reproResult.stdout?.toString('utf8') ?? '', reproResult.stderr?.toString('utf8') ?? '', needsReport, reproResult.execution))
    || report.checks.some((check) =>
      check.status === 'pass' && check.execution === 'success' && isExercisingCheckEvidence(check.tool, check.evidence));

  if (!hasExercisingCheck) {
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
    status: check.status === 'skip' ? 'skip' : 'pass',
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
    ...checks.filter((check) => check.status === 'pass').map((check) => `${check.tool}:pass`),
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
    ...(testResult === undefined ? {} : {
      testMode: options.testModeName ?? testResult.mode,
      testExecution: testResult.execution,
    }),
    ...(reproResult === undefined
      ? {}
      : {
          reproRerun: {
            exitCode: 0,
            stdoutDigest: reproResult.stdoutDigest,
            stderrDigest: reproResult.stderrDigest,
          },
        }),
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

async function directoryExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

export async function observeWork(options: ObserveWorkOptions): Promise<WorkObservation> {
  const executor = options.executor ?? defaultWorkExecutor;
  const env = options.env ?? process.env;
  const worktreeExists = await directoryExists(options.item.binding.worktreeRoot);
  const gitCwd = worktreeExists ? options.item.binding.worktreeRoot : options.repoRoot;

  let branchHeadSha: string | undefined;
  let clean: boolean | undefined;
  let headIsAncestorOfTrunk: boolean | undefined;
  let verdictValid: WorkObservation['verdictValid'];

  if (gitCwd !== undefined) {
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

    if (worktreeExists) {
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

    if (branchHeadSha !== undefined) {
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

      if (options.item.stage === 'review-passed' && options.ledgerRecord !== undefined) {
        try {
          const baseSha = branchHeadSha === options.item.verdict.headSha
            ? options.item.gate.baseSha
            : await (async () => {
                const mb = await execLocal(
                  executor,
                  'git',
                  ['merge-base', options.trunkRef, branchHeadSha],
                  gitCwd,
                  env,
                  5000,
                );
                return mb.exitCode === 0 && mb.stdout.toString('utf8').trim()
                  ? mb.stdout.toString('utf8').trim()
                  : options.item.binding.baseSha;
              })();
          const [currentPatchId, currentDeltaFingerprint, gateLoosening] = await Promise.all([
            computeGitPatchId(gitCwd, baseSha, branchHeadSha),
            computeDeltaFingerprint(gitCwd, baseSha, branchHeadSha),
            detectGateLoosening(gitCwd, baseSha, branchHeadSha),
          ]);
          verdictValid = checkVerdictValidity({
            record: options.ledgerRecord,
            currentHeadSha: branchHeadSha,
            currentPatchId,
            currentBaseSha: baseSha,
            currentDeltaFingerprint,
            ...(options.currentPolicyHash === undefined ? {} : { currentPolicyHash: options.currentPolicyHash }),
            ...(options.authPolicy === undefined ? {} : { authPolicy: options.authPolicy }),
            requireCountersign: gateLoosening.length > 0,
          });
        } catch {
          verdictValid = undefined;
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

  return {
    worktreeExists,
    ...(branchHeadSha === undefined ? {} : { branchHeadSha }),
    ...(clean === undefined ? {} : { clean }),
    ...(headIsAncestorOfTrunk === undefined ? {} : { headIsAncestorOfTrunk }),
    ...(verdictValid === undefined ? {} : { verdictValid }),
    remote,
  };
}
