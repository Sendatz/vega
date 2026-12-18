import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { buildHarnessCommand, resolveCommandLaunch, routeJobs } from '../core/agent-router.js';
import type { AgentJobSpec, AgentRoutingConfig, HarnessCommandSpec, ResolvedAgentAssignment, RoutingOverrides } from '../core/agent-router.js';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import {
  execGit, gitWorktreeRoot, tryAddLinkedWorktreeInProcess, tryCommitAllLooseSync, tryListWorktreeRecordsFast,
  tryMatchHeadTreeOnDisk, tryRemoveLinkedWorktreeInProcess, tryResolveLooseCommit,
} from '../core/git.js';
import { ambientEnv } from '../core/signing-env.js';
import { partitionTaskWaves } from '../core/task-wave-planner.js';
import { withoutReceiptSigningKeys } from './generic.js';

export interface CommandExecutionResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type CommandExecutor = (spec: HarnessCommandSpec) => Promise<CommandExecutionResult>;

export interface GateVerifyResult {
  readonly passed: boolean;
  readonly summary?: string;
}

export type GateVerifier = (input: {
  readonly jobId: string;
  readonly worktreePath: string;
  readonly baseSha: string;
}) => Promise<GateVerifyResult>;

interface DispatchAttempt {
  readonly targetId: string;
  readonly execution: CommandExecutionResult;
  readonly gate?: GateVerifyResult;
}

export interface JobRunOutcome {
  readonly jobId: string;
  readonly status: 'pass' | 'fail' | 'error';
  readonly worktreePath: string;
  readonly branchName?: string;
  readonly branchRetained: boolean;
  readonly attempts: readonly DispatchAttempt[];
  readonly error?: string;
}

export interface BatchDispatchReport {
  readonly status: 'pass' | 'fail';
  readonly jobs: readonly JobRunOutcome[];
}

export interface DispatchAgentJobsOptions {
  readonly repoRoot: string;
  readonly jobs: readonly AgentJobSpec[];
  readonly routing: AgentRoutingConfig;
  readonly routingOverrides?: RoutingOverrides;
  readonly cacheRoot?: string;
  readonly baseRef?: string;
  readonly parallel?: boolean | number;
  readonly isolateWorktrees?: boolean;
  readonly keepBranches?: boolean | 'verified-only' | 'all' | 'none';
  readonly svegaBin?: string;
  readonly executor?: CommandExecutor;
  readonly gateVerifier?: GateVerifier;
}


function isOwnedPath(path: string): boolean {
  if (path !== path.trim() || /[\\*?\p{Cc}]/u.test(path) || /^(?:\/|[a-z]:)/i.test(path)) return false;
  return path.replace(/\/$/, '').split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function schedulingFields(jobId: string, job: Record<string, unknown>) {
  const list = (field: 'ownedPaths' | 'dependsOn' | 'features' | 'resources') => {
    const values = job[field];
    if (values === undefined) return {};
    if (!Array.isArray(values) || !values.every((value): value is string => typeof value === 'string' && value.trim() !== '')) {
      throw new Error(`Invalid ${field} for job ${jobId}: expected an array of nonempty strings`);
    }
    if (field === 'ownedPaths' && !values.every(isOwnedPath)) {
      throw new Error(`Invalid ownedPaths for job ${jobId}: expected plain repository-relative paths without "..", "." or globs`);
    }
    return { [field]: values };
  };
  return { ...list('ownedPaths'), ...list('dependsOn'), ...list('features'), ...list('resources') };
}

export function parseJobsManifest(rawJson: string): readonly AgentJobSpec[] {
  let value: unknown;
  try {
    value = JSON.parse(rawJson);
  } catch (cause) {
    throw new Error('Invalid jobs manifest JSON', { cause });
  }
  const jobs = isRecord(value) ? value.jobs : value;
  if (!Array.isArray(jobs)) throw new Error('Jobs manifest must contain an array of jobs');
  const ids = new Set<string>();
  const specs = jobs.map((job: unknown): AgentJobSpec => {
    if (!isRecord(job) || typeof job.id !== 'string' || !job.id.trim()) throw new Error('Job ID is required');
    const { id, role, prompt, cwd, worktree } = job;
    if (typeof role !== 'string' || !role.trim()) throw new Error(`Job ${id} requires a role`);
    if (prompt !== undefined && typeof prompt !== 'string') throw new Error(`Invalid prompt for job ${id}`);
    if (cwd !== undefined && (typeof cwd !== 'string' || !cwd.trim())) throw new Error(`Invalid cwd for job ${id}`);
    if (worktree !== undefined && (typeof worktree !== 'string' || !worktree.trim())) throw new Error(`Invalid worktree for job ${id}`);
    if (ids.has(id)) throw new Error(`Duplicate job ID: ${id}`);
    ids.add(id);
    return {
      id, role,
      ...(prompt === undefined ? {} : { prompt }),
      ...(cwd === undefined ? {} : { cwd }),
      ...(worktree === undefined ? {} : { worktree }),
      ...schedulingFields(id, job),
    };
  });
  partitionTaskWaves(specs.map(({ id, dependsOn = [] }) => ({ id, dependsOn })));
  return specs;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const executeCommand: CommandExecutor = ({ command, args, cwd, stdin }) => new Promise((resolveResult) => {
  const env = withoutReceiptSigningKeys(ambientEnv());
  const launch = resolveCommandLaunch(command, args, env, cwd);
  const options = { cwd, env, timeout: 1_800_000, maxBuffer: 4 * 1024 * 1024,
    windowsVerbatimArguments: launch.windowsVerbatimArguments ?? false };
  const child = execFile(launch.command, launch.args, options, (error, stdout, stderr) => {
    const exitCode = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
    resolveResult({ exitCode, stdout, stderr: stderr || error?.message || '' });
  });
  child.stdin?.on('error', () => undefined);
  child.stdin?.end(stdin);
});

function isWithin(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    return join(await canonicalPath(dirname(path)), basename(path));
  }
}

async function runAssignment(
  options: DispatchAgentJobsOptions, assignment: ResolvedAgentAssignment,
  repoRoot: string, baseSha: string, worktreeDirectory: string | undefined,
  mutateWorktrees: (operation: () => Promise<unknown>) => Promise<unknown>,
): Promise<JobRunOutcome> {
  const { job } = assignment;
  const checkoutId = worktreeDirectory === undefined ? undefined : randomUUID();
  const branchName = checkoutId === undefined ? undefined : `svega/dispatch/${checkoutId}`;
  const worktreePath = checkoutId === undefined || worktreeDirectory === undefined ? repoRoot : join(worktreeDirectory, checkoutId);
  const executor = options.executor ?? executeCommand;
  const gateVerifier: GateVerifier = options.gateVerifier ?? (async ({ worktreePath, baseSha }) => {
    const result = await executor({ command: options.svegaBin ?? 'svega', args: ['check', '--base', baseSha], cwd: worktreePath });
    return { passed: result.exitCode === 0, summary: result.stderr || result.stdout };
  });
  const attempts: DispatchAttempt[] = [];
  let status: JobRunOutcome['status'] = 'fail';
  let branchRetained = false;
  let created = false;
  let error: string | undefined;
  try {
    const sourceCwd = await realpath(resolve(repoRoot, job.cwd ?? '.'));
    if (!isWithin(sourceCwd, repoRoot)) throw new Error(`Job ${job.id} cwd is outside the repository`);
    if (branchName !== undefined) {
      await mutateWorktrees(async () => {
        if (!await tryAddLinkedWorktreeInProcess(repoRoot, worktreePath, branchName, baseSha)) {
          await execGit(repoRoot, ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '-b', branchName, worktreePath, baseSha]);
        }
      });
      created = true;
    }
    const cwd = await realpath(join(worktreePath, relative(repoRoot, sourceCwd)));
    if (!isWithin(cwd, worktreePath)) throw new Error(`Job ${job.id} cwd is outside its worktree`);
    let target = assignment.target;
    for (;;) {
      const execution = await executor(buildHarnessCommand(target, job.prompt ?? job.id, cwd));
      if (execution.exitCode !== 0) {
        attempts.push({ targetId: target.id, execution });
        break;
      }
      const gate = await gateVerifier({ jobId: job.id, worktreePath, baseSha });
      attempts.push({ targetId: target.id, execution, gate });
      if (gate.passed) {
        status = 'pass';
        break;
      }
      const policy = options.routing.escalation;
      if (policy === undefined || target.id === policy.target) break;
      if (attempts.length >= policy.afterFailures) {
        const escalated = options.routing.targets.find(({ id }) => id === policy.target);
        if (escalated === undefined) throw new Error(`Unknown escalation target: ${policy.target}`);
        target = escalated;
      }
    }
  } catch (cause) {
    status = 'error';
    error = cause instanceof Error ? cause.message : String(cause);
  }
  if (created && branchName !== undefined) {
    branchRetained = options.keepBranches === true || options.keepBranches === 'all'
      || (options.keepBranches === 'verified-only' && status === 'pass');
    try {
      if (branchRetained && status === 'pass') {
        const unchanged = await tryMatchHeadTreeOnDisk(worktreePath);
        if (unchanged === undefined) {
          const fastCommit = tryCommitAllLooseSync(worktreePath, { message: `Complete agent job ${job.id}` });
          if (fastCommit === undefined) {
            await execGit(worktreePath, ['add', '--all']);
            if (await execGit(worktreePath, ['diff', '--cached', '--name-only', '--'])) {
              await execGit(worktreePath, ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', 'commit', '-m', `Complete agent job ${job.id}`]);
            }
          }
        }
      }
      await mutateWorktrees(async () => {
        const fastRemoved = await tryRemoveLinkedWorktreeInProcess(repoRoot, worktreePath, {
          force: true,
          ...(!branchRetained ? { forceDeleteBranch: branchName } : {}),
        });
        if (!fastRemoved) {
          await execGit(repoRoot, ['worktree', 'remove', '--force', '--', worktreePath]);
          if (!branchRetained) await execGit(repoRoot, ['branch', '-D', '--', branchName]);
        }
      });
    } catch (cause) {
      status = 'error';
      error = cause instanceof Error ? cause.message : String(cause);
      branchRetained = true;
    }
  }
  return { jobId: job.id, status, worktreePath, branchRetained, attempts, ...(branchName && { branchName }), ...(error && { error }) };
}

export async function dispatchAgentJobs(options: DispatchAgentJobsOptions): Promise<BatchDispatchReport> {
  const { jobs, routing, routingOverrides, baseRef = 'HEAD', parallel = false, isolateWorktrees = true } = options;
  if (new Set(jobs.map(({ id }) => id)).size !== jobs.length) throw new Error('Duplicate job ID');
  const count = typeof parallel === 'number' ? parallel : parallel ? jobs.length || 1 : 1;
  if (!Number.isSafeInteger(count) || count < 1) throw new Error('Parallelism must be a positive integer');
  if (routing.escalation && (!Number.isSafeInteger(routing.escalation.afterFailures) || routing.escalation.afterFailures < 1)) {
    throw new Error('Escalation requires a positive number of failures');
  }
  const assignments = routeJobs(routing, jobs, routingOverrides);
  const repoRoot = await realpath(await gitWorktreeRoot(options.repoRoot));
  const fastBase = await tryResolveLooseCommit(repoRoot, baseRef);
  const baseSha = typeof fastBase === 'string'
    ? fastBase
    : (await execGit(repoRoot, ['rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`])).trim();
  const worktreeDirectory = isolateWorktrees
    ? await canonicalPath(resolve(options.cacheRoot ?? resolveCacheRoot(), 'worktrees', 'dispatch')) : undefined;
  if (worktreeDirectory !== undefined) {
    const fastRecords = await tryListWorktreeRecordsFast(repoRoot);
    const paths = fastRecords !== undefined
      ? fastRecords.map((r) => r.worktreePath)
      : (await execGit(repoRoot, ['worktree', 'list', '--porcelain', '-z']))
          .split('\0').filter((item) => item.startsWith('worktree ')).map((item) => item.slice(9));
    if (paths.some((path) => isWithin(worktreeDirectory, path))) throw new Error('Dispatch cache must be outside the repository worktrees');
    await ensureDir(worktreeDirectory);
  }
  const outcomes: JobRunOutcome[] = [];
  let metadataUpdate = Promise.resolve();
  const mutateWorktrees = (operation: () => Promise<unknown>) => {
    const result = metadataUpdate.then(operation);
    metadataUpdate = result.then(() => undefined, () => undefined);
    return result;
  };
  const pending = assignments.entries();
  await Promise.all(Array.from({ length: Math.min(count, assignments.length) }, async () => {
    for (const [index, assignment] of pending) {
      outcomes[index] = await runAssignment(options, assignment, repoRoot, baseSha, worktreeDirectory, mutateWorktrees);
    }
  }));
  return { status: outcomes.every(({ status }) => status === 'pass') ? 'pass' : 'fail', jobs: outcomes };
}
