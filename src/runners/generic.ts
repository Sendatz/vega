import { exec, execFile, type ExecFileException } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseEnv } from 'node:util';
import { resolveShellCommandLaunch } from '../core/agent-router.js';
import { ensureDir, prospectivePath, resolveCacheRoot } from '../core/cache.js';
import { TOOL_EVIDENCE } from '../core/check-evidence.js';
import { parseFindings } from '../core/finding-parsers.js';
import { ambientEnv, withoutReceiptSigningKeys } from '../core/signing-env.js';
import type {
  CheckExecutionStatus, CustomCheckDefinition, EnvFileAssertion, RawCheckOutput, StaticCheckOptions, TestRunOptions, TestRunResult,
  TrustStatus,
} from '../types.js';
import { classifyTestExecution } from './test-evidence.js';
import { regularNodeSpec } from './direct-node-spec.js';
import { runObservedNodeTestPlan } from './test-budget-node.js';
import { evaluateOpaqueCommandBudgetBoundary, parseDirectNodeTestInvocation } from './test-plan.js';

function trustRequiredMessage(trustFix = 'svega trust approve'): string {
  return `Repository-defined commands require approval. Run: ${trustFix}`;
}
export { withoutReceiptSigningKeys };

export type GenericCommandExecutor = (
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly timeoutMs: number; readonly windowsVerbatimArguments?: boolean;
  },
) => Promise<{
  readonly exitCode: number | null;
  readonly stdout: Buffer | string;
  readonly stderr: Buffer | string;
  readonly timedOut?: boolean;
}>;

interface ShellResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly failure?: string;
}

function runShell(command: string, cwd: string, options: {
  readonly timeoutMs?: number | undefined;
  readonly env?: NodeJS.ProcessEnv;
  readonly sandboxProfile?: string;
  readonly directNode?: { readonly executable: string; readonly args: readonly string[] };
  readonly executor?: GenericCommandExecutor;
} = {}): Promise<ShellResult> {
  const { timeoutMs, env = ambientEnv(), sandboxProfile, directNode, executor } = options;
  if (executor !== undefined && sandboxProfile === undefined) {
    const cleanEnv = withoutReceiptSigningKeys({ ...env, NODE_TEST_CONTEXT: undefined });
    const execOpts = { cwd, env: cleanEnv, timeoutMs: timeoutMs ?? 0 };
    const launch = resolveShellCommandLaunch(command, process.platform, cleanEnv);
    const pending = directNode !== undefined
      ? executor(directNode.executable, directNode.args, execOpts)
      : executor(launch.command, launch.args, {
        ...execOpts, ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
    return pending.then(
      (res) => {
        const stdout = typeof res.stdout === 'string' ? res.stdout : res.stdout.toString('utf8');
        const stderr = typeof res.stderr === 'string' ? res.stderr : res.stderr.toString('utf8');
        if (res.timedOut) {
          const failure = ['command timed out', stderr].filter(Boolean).join('\n');
          return { exitCode: res.exitCode || 1, stdout, stderr: '', failure };
        }
        return {
          exitCode: res.exitCode ?? 1,
          stdout,
          stderr,
          ...(res.exitCode === null ? { failure: stderr || 'command failed to start' } : {}),
        };
      },
      (error: unknown) => ({
        exitCode: 1, stdout: '', stderr: '', failure: error instanceof Error ? error.message : String(error),
      }),
    );
  }
  return new Promise<ShellResult>((resolve) => {
    const spawnOptions = {
      cwd,
      maxBuffer: 16 * 1024 * 1024,
      env: withoutReceiptSigningKeys({ ...env, NODE_TEST_CONTEXT: undefined }),
      ...(timeoutMs === undefined ? {} : { timeout: timeoutMs }),
    };
    const collect = (error: ExecFileException | null, stdout: string, stderr: string) => {
      const code = error?.code;
      if (error !== null && typeof code !== 'number') {
        resolve({ exitCode: 1, stdout, stderr, failure: error.message });
      } else {
        resolve({ exitCode: typeof code === 'number' ? code : 0, stdout, stderr });
      }
    };
    if (directNode !== undefined) {
      if (sandboxProfile === undefined) execFile(directNode.executable, [...directNode.args], spawnOptions, collect);
      else execFile('/usr/bin/sandbox-exec', ['-p', sandboxProfile, directNode.executable, ...directNode.args], spawnOptions, collect);
    } else if (sandboxProfile === undefined) exec(command, spawnOptions, collect);
    else execFile('/usr/bin/sandbox-exec', ['-p', sandboxProfile, '/bin/sh', '-c', command], spawnOptions, collect);
  }).catch((error: unknown) => ({
    exitCode: 1, stdout: '', stderr: '', failure: error instanceof Error ? error.message : String(error),
  }));
}

export function isInside(root: string, path: string): boolean {
  const fromRoot = relative(root, path);
  return !isAbsolute(fromRoot) && fromRoot !== '..' && !fromRoot.startsWith(`..${sep}`);
}

export async function scratchDirectory(root: string, cache: string, prefix: string): Promise<string> {
  const path = await prospectivePath(resolve(cache), realpathSync.native);
  if (isInside(await realpath(root), path)) throw new Error('Runner cache must be outside the target worktree.');
  await ensureDir(path);
  return mkdtemp(join(path, prefix));
}

async function resolveWorktreePath(worktreeRoot: string, path: string) {
  const root = await realpath(worktreeRoot);
  const target = resolve(worktreeRoot, path);
  const outside = () => new Error(`Path must be inside the worktree: ${path}`);
  if (!isInside(worktreeRoot, target) && !isInside(root, target)) throw outside();
  const resolved = await realpath(target);
  if (!isInside(root, resolved)) throw outside();
  return { root, path: resolved };
}

async function runCustomCheck(
  check: CustomCheckDefinition,
  worktreeRoot: string,
  env?: NodeJS.ProcessEnv,
  executor?: GenericCommandExecutor,
): Promise<RawCheckOutput> {
  const { command, timeoutMs, tool = 'custom', ratchetMode = 'baseline-fingerprint' } = check;
  const start = performance.now();
  const result = {
    tool,
    customCheckId: check.id,
    mode: ratchetMode,
    command,
    ...(check.evidence === undefined ? {} : { evidence: check.evidence }),
  };
  try {
    const { root, path: cwd } = await resolveWorktreePath(worktreeRoot, check.cwd ?? '.');
    const { exitCode, stdout, stderr, failure } = await runShell(command, cwd, {
      timeoutMs,
      ...(env === undefined ? {} : { env }),
      ...(executor === undefined ? {} : { executor }),
    });
    const provenPass = TOOL_EVIDENCE[tool] !== 'exercise'
      || classifyTestExecution({ exitCode, stdout, stderr, workspace: { cwd, root } }).status === 'success';
    const execution: CheckExecutionStatus = failure !== undefined ? 'not-run'
      : exitCode !== 0 ? 'failure'
      : provenPass ? 'success' : 'not-run';
    const parsed = failure === undefined
      ? parseFindings(check.parser ?? 'exit-code', { stdout, stderr, exitCode, command, tool, worktreeRoot: root })
      : { findings: [], error: failure };
    return { ...result, execution, durationMs: performance.now() - start, ...parsed };
  } catch (error) {
    return { ...result, execution: 'not-run', durationMs: performance.now() - start, findings: [], error: messageOf(error) };
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function runGenericCustomChecks(
  options: StaticCheckOptions & {
    readonly trustStatus: TrustStatus;
    readonly trustFix?: string;
    readonly executor?: GenericCommandExecutor;
  },
): Promise<readonly RawCheckOutput[]> {
  const checks = options.policy?.checks ?? [];
  if (checks.length === 0) return [];
  if (options.trustStatus !== 'trusted') {
    return [{
      tool: 'custom', mode: 'baseline-fingerprint', durationMs: 0, findings: [], execution: 'not-run',
      command: 'svega custom checks', error: trustRequiredMessage(options.trustFix),
    }];
  }
  const results: RawCheckOutput[] = [];
  for (const check of checks) {
    results.push(await runCustomCheck(check, options.profile.worktreeRoot, options.env, options.executor));
  }
  return results;
}

export function quoteShellArgument(value: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    const escaped = value.replace(/(\\*)("|%|$)/g, (_match: string, slashes: string, special: string) =>
      slashes + slashes + (special === '"' ? '""' : special === '%' ? '"^%"' : ''));
    return `"${escaped}"`;
  }
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

const shellWord = /(?:'[^']*'|"[^"$`\\]*"|\\[^\r\n]|[^\s'"\\$`;&|()<>])+/;
const directShellCommand = new RegExp(`^(${shellWord.source})(?:[\\t ]+${shellWord.source})*$`);

function isDirectDockerCommand(command: string): boolean {
  const executable = directShellCommand.exec(command)?.[1];
  return executable !== undefined && basename(executable.replace(/^(['"])(.*)\1$/, '$2')) === 'docker';
}

export async function assertEnvFile(worktreeRoot: string, assertion: EnvFileAssertion): Promise<void> {
  const { path, equals } = assertion;
  let contents: string;
  try {
    const { path: file } = await resolveWorktreePath(worktreeRoot, path);
    contents = await readFile(file, 'utf8');
  } catch (error) {
    const detail = error instanceof Error && 'code' in error && error.code === 'ENOENT' ? 'missing' : messageOf(error);
    throw new Error(`Required env file "${path}" cannot be read: ${detail}.`);
  }
  const values = parseEnv(contents);
  for (const [key, expected] of Object.entries(equals)) {
    if (!Object.hasOwn(values, key) || values[key] !== expected) {
      throw new Error(`Required env file "${path}" does not match the required value for "${key}".`);
    }
  }
}

export function scrubProcessEnv(baseEnv: NodeJS.ProcessEnv, keys: readonly string[]) {
  const env = { ...baseEnv };
  const scrubbedKeys: string[] = [];
  for (const key of keys) {
    if (env[key] === undefined) continue;
    delete env[key];
    scrubbedKeys.push(key);
  }
  return { env, scrubbedKeys };
}

export function previewTestCommand({ spec, mode, isolated = false, file, files, worktreeRoot, env }: TestRunOptions) {
  const baseCommand = (isolated ? spec?.isolatedCommand : spec?.command)?.trim() ?? '';
  const directLaunch = baseCommand !== '' && files !== undefined && files.length > 0
    ? parseDirectNodeTestInvocation(baseCommand, { ...(env ?? ambientEnv()), NODE_OPTIONS: undefined })
    : undefined;
  const command = baseCommand && file !== undefined
    ? `${baseCommand} ${quoteShellArgument(resolve(worktreeRoot, file))}`
    : baseCommand && directLaunch !== undefined && directLaunch.explicitFiles.length === 0 && files !== undefined && files.length > 0
      ? `${baseCommand} ${files.map((f) => quoteShellArgument(resolve(worktreeRoot, f))).join(' ')}`
      : baseCommand;
  return {
    command,
    mode, isolated,
    readOnlyWorktree: spec?.readOnlyWorktree ?? false,
    scrubbedEnvKeys: spec?.scrubEnv ?? [],
    requireEnvFile: spec?.requireEnvFile,
  };
}

export async function runGenericTest(options: TestRunOptions & {
  readonly trustStatus?: TrustStatus;
  readonly trustFix?: string;
  readonly dryRun?: boolean;
  readonly executor?: GenericCommandExecutor;
}): Promise<TestRunResult> {
  const start = performance.now();
  const { mode, spec, worktreeRoot } = options;
  const { command, isolated, readOnlyWorktree, requireEnvFile, scrubbedEnvKeys } = previewTestCommand(options);
  const base = { tool: 'generic-test', mode, command } as const;
  try {
    if (spec === undefined || !command) {
      throw new Error(`No ${isolated ? 'isolated' : 'test'} command configured for mode "${mode}".`);
    }
    if (options.trustStatus !== 'trusted') throw new Error(trustRequiredMessage(options.trustFix));
    if (options.dryRun) {
      return {
        ...base, status: 'pass', execution: { status: 'not-run' }, exitCode: 0, durationMs: 0, stdout: '', stderr: '', scrubbedEnvKeys,
        ...(options.impact === undefined ? {} : { impact: options.impact }),
      };
    }
    if (requireEnvFile !== undefined) await assertEnvFile(worktreeRoot, requireEnvFile);
    const sandbox = readOnlyWorktree && process.platform === 'darwin' && !isDirectDockerCommand(command) ? {
      sandboxProfile: `(version 1)(allow default)(deny file-write* (subpath ${JSON.stringify(await realpath(worktreeRoot))}))`,
    } : {};
    const scratch = await scratchDirectory(worktreeRoot, options.cacheRoot ?? resolveCacheRoot(), 'test-');
    try {
      const tmp = join(scratch, 'tmp');
      const cache = join(scratch, 'cache');
      await ensureDir(tmp);
      await ensureDir(cache);
      const { env, scrubbedKeys } = scrubProcessEnv(options.env ?? ambientEnv(), scrubbedEnvKeys);
      const runEnv = { ...env, ...spec.env, TMPDIR: tmp, XDG_CACHE_HOME: cache };
      const rawCommand = isolated ? spec.isolatedCommand : spec.command;
      const trimmedRawCommand = rawCommand?.trim() ?? '';
      const plan = options.budgetPlan;
      const budgetedNode = plan !== undefined
        && sandbox.sandboxProfile === undefined
        && (plan.budget.adapter === undefined || plan.budget.adapter === 'auto' || plan.budget.adapter === 'node-test')
        ? parseDirectNodeTestInvocation(trimmedRawCommand, runEnv)
        : undefined;
      if (plan !== undefined && budgetedNode !== undefined) {
        const explicitFiles = options.files !== undefined && options.files.length > 0 && budgetedNode.explicitFiles.length === 0
          ? options.files
          : options.file !== undefined && budgetedNode.explicitFiles.length === 0
            ? [options.file]
            : budgetedNode.explicitFiles;
        const observed = await runObservedNodeTestPlan({
          worktreeRoot,
          scratchDir: scratch,
          executable: budgetedNode.executable,
          nodeArgs: budgetedNode.nodeArgs,
          explicitFiles,
          stdoutReporter: budgetedNode.stdoutReporter,
          env: runEnv,
          plan,
        });
        return {
          ...base,
          exitCode: observed.exitCode,
          status: observed.exitCode === 0 ? 'pass' : 'fail',
          stdout: observed.stdout,
          stderr: observed.stderr,
          scrubbedEnvKeys: scrubbedKeys,
          execution: observed.execution,
          budget: observed.budget,
          ...(options.impact === undefined ? {} : { impact: options.impact }),
          durationMs: performance.now() - start,
        };
      }
      const hasFilteredFiles = options.files !== undefined && options.files.length > 0 && rawCommand === trimmedRawCommand;
      const directNode = rawCommand === command || hasFilteredFiles
        ? await regularNodeSpec(command, worktreeRoot, withoutReceiptSigningKeys({ ...runEnv, NODE_TEST_CONTEXT: undefined }))
        : undefined;
      const { exitCode, stdout, stderr, failure } = await runShell(command, worktreeRoot, {
        ...sandbox,
        env: runEnv,
        ...(directNode === undefined ? {} : { directNode }),
        ...(options.executor === undefined ? {} : { executor: options.executor }),
      });
      const boundary = plan !== undefined ? await evaluateOpaqueCommandBudgetBoundary(worktreeRoot, plan, command) : undefined;
      const baseStderr = failure === undefined ? stderr : [stderr, failure].filter(Boolean).join('\n');
      const mergedStderr = boundary?.blockingMessage === undefined
        ? baseStderr
        : [baseStderr, boundary.blockingMessage].filter(Boolean).join('\n');
      const finalExitCode = boundary?.blockingMessage !== undefined && exitCode === 0 ? 1 : exitCode;
      return {
        ...base, exitCode: finalExitCode, stdout, scrubbedEnvKeys: scrubbedKeys,
        execution: classifyTestExecution({
          exitCode, stdout, stderr, workspace: { cwd: worktreeRoot, root: worktreeRoot },
          ...(directNode === undefined ? {} : { nodeSpecFiles: directNode.args.slice(2) }),
          ...(failure === undefined ? {} : { startupFailure: failure }),
        }),
        status: failure !== undefined ? 'error' : finalExitCode === 0 ? 'pass' : 'fail',
        stderr: mergedStderr,
        durationMs: performance.now() - start,
        ...(boundary === undefined ? {} : { budget: boundary.budget }),
        ...(options.impact === undefined ? {} : { impact: options.impact }),
      };
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  } catch (error) {
    return {
      ...base, status: 'error', execution: { status: 'not-run' }, exitCode: 1,
      durationMs: performance.now() - start, stdout: '', stderr: messageOf(error), scrubbedEnvKeys: [],
    };
  }
}
