import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { constants } from 'node:os';
import { join, posix, sep } from 'node:path';
import { selectMappedFeatures } from '../core/feature-map.js';
import { execGit } from '../core/git.js';
import { INEXACT_NUMBER, parseObservationJson } from '../core/observation-json.js';
import { matchesEvidencePath } from '../core/policy-pack.js';
import { withoutReceiptSigningKeys } from '../core/signing-env.js';
import type { FeatureMapEntry, TrustStatus, VerifyDriverSpec } from '../types.js';
import { isInside } from './generic.js';
import { canonicalPath } from './verify.js';

export interface FeatureDriverAuthorization {
  readonly trust: TrustStatus;
  readonly approvedDriverIds: readonly string[];
}

export interface FeatureDriverStep {
  readonly command: string;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly stdoutSha256: string;
  readonly stderrSha256: string;
}

export interface FeatureDriverSteps {
  readonly start?: FeatureDriverStep;
  readonly diagnose?: FeatureDriverStep;
  readonly exercise?: FeatureDriverStep;
  readonly teardown?: FeatureDriverStep;
}

export interface FeatureDriverArtifact {
  readonly path: string;
  readonly sha256: string;
}

export interface FeatureDriverEvidence {
  readonly featureId: string;
  readonly required: boolean;
  readonly scenario?: string;
  readonly driverId: string;
  readonly status: 'pass' | 'fail' | 'blocked';
  readonly reasons: readonly string[];
  readonly expected?: unknown;
  readonly observed?: unknown;
  readonly workdir?: string;
  readonly port?: number;
  readonly steps: FeatureDriverSteps;
  readonly artifacts: readonly FeatureDriverArtifact[];
  readonly reproduced?: true;
}

export interface FeatureDriverReport {
  readonly status: 'pass' | 'fail' | 'none';
  readonly baseSha: string;
  readonly headSha: string;
  readonly runDir?: string;
  readonly changedPaths: readonly string[];
  readonly uncoveredPaths: readonly string[];
  readonly requiredFeatureIds: readonly string[];
  readonly features: readonly FeatureDriverEvidence[];
}

export interface FeatureDriverOptions {
  readonly repoRoot: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly cacheRoot: string;
  readonly featureMap: readonly FeatureMapEntry[];
  readonly drivers: readonly VerifyDriverSpec[];
  readonly authorization: FeatureDriverAuthorization;
  readonly expected?: Readonly<Record<string, string>>;
}

type MutableSteps = { -readonly [K in keyof FeatureDriverSteps]: FeatureDriverSteps[K] };

interface StepOutcome {
  readonly evidence: FeatureDriverStep;
  readonly tail: string;
  readonly signal: NodeJS.Signals | null;
  readonly stoppedByRunner: boolean;
}

interface RunningStep {
  readonly done: Promise<StepOutcome>;
  readonly exited: () => boolean;
  readonly stop: () => Promise<StepOutcome>;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 300_000;
const TAIL_BYTES = 2_048;
const POLL_MS = 100;
const DRAIN_MS = 2_000;
const OBSERVED_FILE = 'observed.json';
const REQUESTABLE_SIGNALS: ReadonlySet<NodeJS.Signals> = new Set(['SIGTERM', 'SIGINT', 'SIGKILL']);
const SIGTERM_EXIT_CODE = 128 + constants.signals.SIGTERM;
const SHELL_TOKEN = /((?:\\\n)+|#.*)|((?:\d(?:\d|\\\n)*)?(?:<[&>]?|>[>&|]?))|([;&|()\n]+)|((?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|[^\s;&|()<>'"\\])+)/g;
const COMMAND_PREFIX = /^(?:exec|env|command|[A-Za-z_]\w*=.*)$/;
const DAEMON_LAUNCHER = /^(?:.*\/)?(?:setsid|nohup)$/;
const DAEMON_FLAG = /^--(?:detach|daemonize)(?:=(.*))?$/;
const DAEMON_OFF = /^(?:no|false|off|0)$/i;
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

function isErrno(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function boundedTimeout(driver: VerifyDriverSpec): number {
  const requested = driver.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return Number.isFinite(requested) && requested > 0 ? Math.min(Math.floor(requested), MAX_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;
}

function daemonRequest(command: string): string | undefined {
  const words: { readonly text: string; readonly leads: boolean }[] = [];
  let leads = true;
  let redirected = false;
  for (const [, skipped, redirect, separator, raw] of command.matchAll(SHELL_TOKEN)) {
    if (skipped !== undefined) continue;
    const isTarget = redirected;
    redirected = redirect !== undefined;
    if (separator !== undefined) leads = true;
    if (raw === undefined || isTarget) continue;
    const text = raw.replace(/\\\n|["'\\]/g, '');
    words.push({ text, leads });
    leads &&= COMMAND_PREFIX.test(text);
  }
  return words.find(({ text, leads: isCommand }, index) => {
    if (isCommand && DAEMON_LAUNCHER.test(text)) return true;
    const flag = DAEMON_FLAG.exec(text);
    const next = words[index + 1];
    return flag !== null && !DAEMON_OFF.test(flag[1] ?? (next?.leads === false ? next.text : ''));
  })?.text;
}

function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (error) {
    if (!isErrno(error, 'ESRCH') && !isErrno(error, 'EPERM')) throw error;
  }
}

function startStep(command: string, cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number): RunningStep {
  const stdoutHash = createHash('sha256');
  const stderrHash = createHash('sha256');
  let tail = '';
  let timedOut = false;
  let exited = false;
  let stopping = false;
  const child = spawn(command, { shell: true, cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (chunk: Buffer) => {
    stdoutHash.update(chunk);
    tail = (tail + chunk.toString('utf8')).slice(-TAIL_BYTES);
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderrHash.update(chunk);
    tail = (tail + chunk.toString('utf8')).slice(-TAIL_BYTES);
  });
  const timer = setTimeout(() => {
    timedOut = true;
    killGroup(child.pid);
  }, timeoutMs);
  let drain: NodeJS.Timeout | undefined;
  child.on('exit', () => {
    exited = true;
    clearTimeout(timer);
    killGroup(child.pid);
    drain = setTimeout(() => {
      child.stdout.destroy();
      child.stderr.destroy();
    }, DRAIN_MS);
  });
  let launchError = '';
  child.on('error', (error) => {
    launchError = error.message;
  });
  const done = new Promise<StepOutcome>((resolveDone) => {
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      clearTimeout(drain);
      exited = true;
      resolveDone({
        evidence: {
          command, exitCode: launchError === '' ? code : null, timedOut,
          stdoutSha256: stdoutHash.digest('hex'), stderrSha256: stderrHash.digest('hex'),
        },
        tail: `${tail}${launchError}`,
        signal,
        stoppedByRunner: stopping && signal === 'SIGKILL',
      });
    });
  });
  return {
    done,
    exited: () => exited,
    stop: () => {
      stopping = !exited;
      killGroup(child.pid);
      return done;
    },
  };
}

function runStep(command: string, cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<StepOutcome> {
  return startStep(command, cwd, env, timeoutMs).done;
}

interface Shutdown {
  readonly endedEarly: boolean;
  readonly operation: FeatureContext['operation'];
  readonly teardown: FeatureDriverStep | undefined;
  readonly teardownDeclared: boolean;
}

function serviceFailure(outcome: StepOutcome, shutdown: Shutdown): string | undefined {
  const { timedOut, exitCode } = outcome.evidence;
  const { endedEarly, operation, teardown, teardownDeclared } = shutdown;
  if (timedOut) return 'Service exceeded its lifetime limit.';
  if (exitCode === SIGTERM_EXIT_CODE && !endedEarly && operation === 'change' && teardown?.exitCode === 0) return undefined;
  if (exitCode !== null && exitCode !== 0) return `Service exited with ${exitCode}.`;
  if (exitCode === 0) return endedEarly ? 'Service exited before teardown; the start command must stay in the foreground.' : undefined;
  if (outcome.signal === null) return 'Service ended without an exit status.';
  if (outcome.stoppedByRunner) return undefined;
  const requested = !endedEarly && teardownDeclared && REQUESTABLE_SIGNALS.has(outcome.signal);
  return requested ? undefined : 'Service exited with a signal.';
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((ready, failed) => {
    server.once('error', failed);
    server.listen(0, '127.0.0.1', ready);
  });
  const address = server.address();
  await new Promise<void>((closed) => server.close(() => closed()));
  if (address === null || typeof address === 'string') throw new Error('Could not reserve a local port.');
  return address.port;
}

export async function changedPathsWithPreviousNames(
  repoRoot: string, baseSha: string, headSha: string,
): Promise<readonly string[]> {
  const output = await execGit(repoRoot, [
    '-c', 'diff.autoRefreshIndex=false', 'diff', '--name-status', '-z', '-M', '--no-ext-diff', '--no-textconv',
    baseSha, headSha, '--',
  ]);
  const fields = output.split('\0');
  const paths = new Set<string>();
  let index = 0;
  while (index < fields.length) {
    const status = fields[index] ?? '';
    if (status === '') {
      index += 1;
      continue;
    }
    const width = status.startsWith('R') || status.startsWith('C') ? 2 : 1;
    for (const path of fields.slice(index + 1, index + 1 + width)) if (path !== '') paths.add(path);
    index += 1 + width;
  }
  return [...paths].sort();
}

async function evidenceFiles(dir: string): Promise<readonly string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch((error: unknown) => {
    if (isErrno(error, 'ENOENT')) return [];
    throw error;
  });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => posix.join(...join(entry.parentPath, entry.name).slice(dir.length + 1).split(sep)))
    .sort();
}

async function requiredArtifacts(
  dir: string, globs: readonly string[],
): Promise<{ readonly artifacts: readonly FeatureDriverArtifact[]; readonly absent: readonly string[] }> {
  const files = await evidenceFiles(dir);
  const matched = new Set<string>();
  const absent: string[] = [];
  for (const glob of globs) {
    const pattern = glob.split(sep).join(posix.sep);
    const hits = files.filter((file) => file === glob || matchesEvidencePath(pattern, file));
    if (hits.length === 0) absent.push(glob);
    for (const file of hits) matched.add(file);
  }
  const artifacts = await Promise.all([...matched].map(async (path) => ({ path, sha256: sha256(await readFile(join(dir, path))) })));
  return { artifacts, absent };
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function rejection(subject: string, problem: 'syntax' | 'number', syntax: string): string {
  return `${subject} ${problem === 'syntax' ? syntax : INEXACT_NUMBER}`;
}

function parseObservedBytes(bytes: Uint8Array): ReturnType<typeof parseObservationJson> {
  let text: string;
  try {
    text = strictUtf8.decode(bytes);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return { ok: false, problem: 'syntax' };
  }
  return parseObservationJson(text);
}

function safeName(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 48) || 'feature';
}

async function worktreeState(repoRoot: string): Promise<string> {
  return execGit(repoRoot, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all']);
}

async function testedTreeChanged(tree: string, revision: string): Promise<boolean> {
  try {
    const [top, head, status] = await Promise.all([
      execGit(tree, ['rev-parse', '--show-toplevel']), execGit(tree, ['rev-parse', 'HEAD']), worktreeState(tree),
    ]);
    return top.trim() !== tree || head.trim() !== revision || status !== '';
  } catch {
    return true;
  }
}

async function removeTestedTree(repoRoot: string, tree: string): Promise<string | undefined> {
  const remove = (): Promise<string> => execGit(repoRoot, ['worktree', 'remove', '--force', '--force', '--', tree]);
  try {
    await remove().catch(async () => {
      await rm(tree, { recursive: true, force: true });
      await remove();
    });
    return undefined;
  } catch (error) {
    return `Could not remove the tested tree: ${message(error)}`;
  }
}

interface FeatureContext {
  readonly options: FeatureDriverOptions;
  readonly runDir: string;
  readonly operation: 'change' | 'baseline';
  readonly revision: string;
}

interface Oracle {
  readonly expected: unknown;
  readonly before?: { readonly value: unknown };
}

function evidenceOf(entry: FeatureMapEntry, fields: Omit<FeatureDriverEvidence, 'featureId' | 'required' | 'scenario' | 'driverId'>): FeatureDriverEvidence {
  return {
    featureId: entry.id,
    required: entry.required === true,
    ...(entry.scenario === undefined ? {} : { scenario: entry.scenario }),
    driverId: entry.driverId,
    ...fields,
  };
}

function blocked(entry: FeatureMapEntry, reason: string): FeatureDriverEvidence {
  return evidenceOf(entry, { status: 'blocked', reasons: [reason], steps: {}, artifacts: [] });
}

async function runFeature(
  entry: FeatureMapEntry, driver: VerifyDriverSpec, expectedRaw: string, context: FeatureContext,
): Promise<FeatureDriverEvidence> {
  const { options, runDir, operation, revision } = context;
  const parsedExpected = parseObservationJson(expectedRaw);
  if (!parsedExpected.ok) {
    return blocked(entry, rejection('Expected value in trusted policy', parsedExpected.problem, 'is not valid JSON.'));
  }
  let oracle: Oracle = { expected: parsedExpected.value };
  if (operation === 'baseline') {
    if ((entry.scenario ?? '').trim() === '') return blocked(entry, 'A baseline run needs a named scenario.');
    const beforeRaw = driver.envTemplate?.['SVEGA_BEFORE_JSON'];
    if (beforeRaw === undefined) return blocked(entry, 'No approved before observation is fixed in trusted policy.');
    const before = parseObservationJson(beforeRaw);
    if (!before.ok) return blocked(entry, rejection('Approved before observation', before.problem, 'is not valid JSON.'));
    if (canonical(before.value) === canonical(oracle.expected)) {
      return blocked(entry, 'Approved before observation must differ from the expected value.');
    }
    oracle = { ...oracle, before };
    if (await worktreeState(options.repoRoot) !== '') {
      return blocked(entry, 'A baseline run needs a clean target worktree; commit or move uncommitted changes first.');
    }
  }
  const featureDir = await mkdtemp(join(runDir, `${safeName(entry.id)}-`));
  const tree = join(featureDir, 'tree');
  await execGit(options.repoRoot, [
    '-c', 'core.hooksPath=/dev/null', '-c', 'submodule.recurse=false',
    'worktree', 'add', '--detach', '--', tree, revision,
  ]);
  let cleanupFailure: string | undefined;
  const evidence = await driveFeature(entry, driver, oracle, context, featureDir, tree)
    .finally(async () => {
      cleanupFailure = await removeTestedTree(options.repoRoot, tree);
    });
  if (cleanupFailure === undefined) return evidence;
  const { reproduced: _voided, ...rest } = evidence;
  return { ...rest, status: 'fail', reasons: [...evidence.reasons, cleanupFailure] };
}

async function driveFeature(
  entry: FeatureMapEntry, driver: VerifyDriverSpec, oracle: Oracle, context: FeatureContext,
  featureDir: string, tree: string,
): Promise<FeatureDriverEvidence> {
  const { options, revision } = context;
  const { expected, before } = oracle;
  const timeoutMs = boundedTimeout(driver);
  const [workdir, tmpDir, evidenceDir] = [join(featureDir, 'work'), join(featureDir, 'tmp'), join(featureDir, 'evidence')];
  const serviceEvidenceDir = join(featureDir, 'service-evidence');
  await Promise.all([workdir, tmpDir, evidenceDir, serviceEvidenceDir].map((dir) => mkdir(dir, { recursive: true })));
  const port = await freePort();
  const observedPath = join(evidenceDir, OBSERVED_FILE);
  const { SVEGA_OBSERVED_JSON: _observed, ...template } = driver.envTemplate ?? {};
  const env = withoutReceiptSigningKeys({
    ...(process.env['PATH'] === undefined ? {} : { PATH: process.env['PATH'] }),
    ...template,
    HOME: workdir,
    TMPDIR: tmpDir,
    SVEGA_REPO_ROOT: tree,
    SVEGA_BASE_SHA: options.baseSha,
    SVEGA_HEAD_SHA: options.headSha,
    SVEGA_FEATURE_ID: entry.id,
    SVEGA_SCENARIO: entry.scenario ?? '',
    SVEGA_WORKDIR: workdir,
    SVEGA_TMP_DIR: tmpDir,
    SVEGA_DB_PATH: join(tmpDir, 'state.db'),
    SVEGA_PORT: String(port),
    SVEGA_EVIDENCE_DIR: evidenceDir,
  });
  const serviceEnv: NodeJS.ProcessEnv = { ...env, SVEGA_EVIDENCE_DIR: serviceEvidenceDir };
  const exerciseEnv: NodeJS.ProcessEnv = { ...env, SVEGA_OBSERVED_JSON: observedPath };
  const reasons: string[] = [];
  const steps: MutableSteps = {};
  let artifacts: readonly FeatureDriverArtifact[] = [];
  let exercised: readonly FeatureDriverArtifact[] = [];
  let observed: unknown;
  let service: RunningStep | undefined;
  let matchedBefore = false;
  const callerState = await worktreeState(options.repoRoot);
  try {
    if (driver.start !== undefined) {
      service = startStep(driver.start, tree, serviceEnv, timeoutMs * 4);
    }
    if (driver.diagnose !== undefined) {
      const deadline = Date.now() + timeoutMs;
      let ready = false;
      for (;;) {
        const probe = await runStep(driver.diagnose, tree, serviceEnv, Math.max(1, deadline - Date.now()));
        steps.diagnose = probe.evidence;
        if (probe.evidence.exitCode === 0) {
          ready = true;
          break;
        }
        if (service === undefined || service.exited() || Date.now() >= deadline) {
          reasons.push(`Diagnose failed: ${probe.tail.trim()}`);
          break;
        }
        await sleep(POLL_MS);
      }
      if (!ready) return evidenceOf(entry, { status: 'fail', reasons, expected, workdir: featureDir, port, steps, artifacts });
    }
    await rm(evidenceDir, { recursive: true, force: true });
    await mkdir(evidenceDir);
    const exercise = await runStep(driver.exercise, tree, exerciseEnv, timeoutMs);
    steps.exercise = exercise.evidence;
    const failedOnBase = before !== undefined && exercise.evidence.exitCode === 1;
    if (exercise.evidence.timedOut) reasons.push(`Exercise exceeded ${timeoutMs}ms.`);
    else if (exercise.evidence.exitCode !== 0) reasons.push(`Exercise exited with ${String(exercise.evidence.exitCode)}: ${exercise.tail.trim()}`);
    if (!exercise.evidence.timedOut && (exercise.evidence.exitCode === 0 || failedOnBase)) {
      const bytes = await readFile(observedPath).catch((error: unknown) => {
        if (isErrno(error, 'ENOENT')) return undefined;
        throw error;
      });
      const parsed = bytes === undefined ? undefined : parseObservedBytes(bytes);
      if (parsed === undefined) reasons.push('Exercise did not write observed JSON.');
      else if (!parsed.ok) reasons.push(rejection('Observed JSON', parsed.problem, 'is malformed.'));
      else {
        observed = parsed.value;
        if (!failedOnBase) {
          if (canonical(observed) !== canonical(expected)) reasons.push('Observed JSON does not match the expected value.');
        } else if (canonical(observed) === canonical(before.value)) matchedBefore = true;
        else reasons.push('Observed JSON does not match the approved before observation.');
      }
    }
    exercised = (await requiredArtifacts(evidenceDir, driver.evidenceGlob ?? [])).artifacts;
  } catch (error) {
    reasons.push(`Driver run failed: ${message(error)}`);
  } finally {
    const endedEarly = service?.exited() === true;
    try {
      if (driver.teardown !== undefined) {
        const teardown = await runStep(driver.teardown, tree, env, timeoutMs);
        steps.teardown = teardown.evidence;
        if (teardown.evidence.timedOut) reasons.push(`Teardown exceeded ${timeoutMs}ms.`);
        else if (teardown.evidence.exitCode !== 0) reasons.push(`Teardown exited with ${String(teardown.evidence.exitCode)}: ${teardown.tail.trim()}`);
      }
    } catch (error) {
      reasons.push(`Teardown failed: ${message(error)}`);
    } finally {
      if (service !== undefined) {
        const stopped = await service.stop();
        steps.start = stopped.evidence;
        const failure = serviceFailure(stopped, {
          endedEarly, operation: context.operation, teardown: steps.teardown,
          teardownDeclared: driver.teardown !== undefined,
        });
        if (failure !== undefined) reasons.push(failure);
      }
    }
  }
  if (steps.exercise !== undefined) {
    try {
      const final = await requiredArtifacts(evidenceDir, driver.evidenceGlob ?? []);
      artifacts = final.artifacts;
      for (const glob of final.absent) reasons.push(`Required artifact is absent: ${glob}`);
      for (const { path, sha256: digest } of exercised) {
        const kept = artifacts.find((artifact) => artifact.path === path);
        if (kept === undefined) reasons.push(`Required artifact was removed after the exercise: ${path}`);
        else if (kept.sha256 !== digest) reasons.push(`Required artifact changed after the exercise: ${path}`);
      }
    } catch (error) {
      reasons.push(`Artifact check failed: ${message(error)}`);
    }
  }
  if (await worktreeState(options.repoRoot) !== callerState) reasons.push('Driver modified the target worktree.');
  if (await testedTreeChanged(tree, revision)) reasons.push('Driver modified the target worktree checkout under test.');
  return evidenceOf(entry, {
    status: reasons.length === 0 ? 'pass' : 'fail', reasons, expected,
    ...(observed === undefined ? {} : { observed }),
    workdir: featureDir, port, steps, artifacts,
    ...(matchedBefore && reasons.length === 1 ? { reproduced: true as const } : {}),
  });
}

async function resolveCommit(repoRoot: string, sha: string): Promise<string> {
  return (await execGit(repoRoot, ['rev-parse', '--verify', '--end-of-options', `${sha}^{commit}`])).trim();
}

async function evaluate(options: FeatureDriverOptions, operation: 'change' | 'baseline'): Promise<FeatureDriverReport> {
  const [root, cache] = await Promise.all([realpath(options.repoRoot), canonicalPath(options.cacheRoot)]);
  if (isInside(root, cache)) throw new Error('Feature driver cache must be outside the target worktree.');
  const [baseSha, headSha, checkedOut] = await Promise.all([
    resolveCommit(root, options.baseSha), resolveCommit(root, options.headSha), resolveCommit(root, 'HEAD'),
  ]);
  const changedPaths = await changedPathsWithPreviousNames(root, baseSha, headSha);
  const selected = selectMappedFeatures(changedPaths, options.featureMap);
  const uncoveredPaths = changedPaths.filter((path) => selectMappedFeatures([path], options.featureMap).length === 0);
  const requiredFeatureIds = selected.filter((entry) => entry.required === true).map((entry) => entry.id);
  const summary = { baseSha, headSha, changedPaths, uncoveredPaths, requiredFeatureIds };
  if (selected.length === 0) return { status: 'none', ...summary, features: [] };

  await mkdir(cache, { recursive: true });
  const runDir = await mkdtemp(join(cache, 'feature-driver-'));
  const context: FeatureContext = {
    options: { ...options, repoRoot: root, baseSha, headSha }, runDir, operation,
    revision: operation === 'baseline' ? baseSha : headSha,
  };
  const features: FeatureDriverEvidence[] = [];
  for (const entry of selected) {
    const driver = options.drivers.find((candidate) => candidate.id === entry.driverId);
    const expectedRaw = options.expected?.[entry.id] ?? driver?.envTemplate?.['SVEGA_EXPECTED_JSON'];
    const daemon = daemonRequest(driver?.start ?? '');
    if (checkedOut !== headSha) features.push(blocked(entry, 'Target worktree HEAD is not the evaluated head commit.'));
    else if (driver === undefined) features.push(blocked(entry, `No driver is defined for ${entry.driverId}.`));
    else if (options.authorization.trust !== 'trusted' || !options.authorization.approvedDriverIds.includes(driver.id)) {
      features.push(blocked(entry, `Driver ${driver.id} is not authorized by trust policy.`));
    } else if (daemon !== undefined) {
      features.push(blocked(entry, `Driver ${driver.id} start command requests background daemonization (${daemon}), which is unsupported. Remove it and run the service in the foreground so the runner can stop it.`));
    } else if (expectedRaw === undefined) features.push(blocked(entry, 'No independent expected value is fixed in trusted policy.'));
    else features.push(await runFeature(entry, driver, expectedRaw, context));
  }
  return {
    status: features.every((feature) => feature.status === 'pass') ? 'pass' : 'fail',
    ...summary, runDir, features,
  };
}

export async function runFeatureDrivers(options: FeatureDriverOptions): Promise<FeatureDriverReport> {
  return evaluate(options, 'change');
}

export async function runFeatureBaseline(options: FeatureDriverOptions): Promise<FeatureDriverReport> {
  return evaluate(options, 'baseline');
}
