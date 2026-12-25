import { accessSync, constants, lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { OrchestratorKind } from '../types.js';
import type { SkillStatus } from '../core/skill-ecosystem.js';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import {
  execGit, gitWorktreeRoot, gitWorktreeRootSync, isSimpleValidBranchName, resolveLocalGitDirs, tryAddLinkedWorktreeInProcess,
  tryIsLooseCommitAncestor, tryIsWorktreeCleanAtHead, tryListWorktreeRecordsFast, tryRemoveLinkedWorktreeInProcess,
  tryResolveLooseCommit, trySafeDeleteLooseBranchInProcess,
} from '../core/git.js';
import { releaseLock } from '../core/lock.js';
import { isAbsentFromSystemPathDir, isImmutableSystemPathDir } from '../core/path-lookup.js';
import { ambientEnv } from '../core/signing-env.js';
import { acquireWorkLockWithRetry } from '../core/work.js';

export const ALL_ORCHESTRATORS = [
  'git-worktree', 'orca', 't3', 'conductor', 'superset', 'vibe-kanban',
] as const satisfies readonly OrchestratorKind[];

export type OrchestratorStatus = { readonly kind: OrchestratorKind } & (
  | { readonly available: true; readonly path: string }
  | { readonly available: false }
);

export interface OrchestratorDetectionOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly platform?: NodeJS.Platform;
}

const programs: Readonly<Record<OrchestratorKind, string>> = {
  'git-worktree': 'git', orca: 'orca', t3: 't3', conductor: 'conductor', superset: 'superset', 'vibe-kanban': 'vibe-kanban',
};
const applications: Partial<Record<OrchestratorKind, string>> = {
  orca: 'Orca', t3: 'T3 Code', conductor: 'Conductor', superset: 'Superset', 'vibe-kanban': 'Vibe Kanban',
};

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

const systemExecutableMemo = new Map<string, boolean>();

function isSystemOrLiveExecutable(candidate: string, directory: string, nativePlatform: boolean): boolean {
  if (!nativePlatform || !isImmutableSystemPathDir(directory)) return isExecutable(candidate);
  if (isAbsentFromSystemPathDir(directory, basename(candidate))) return false;
  const cached = systemExecutableMemo.get(candidate);
  if (cached !== undefined) return cached;
  const ok = isExecutable(candidate);
  systemExecutableMemo.set(candidate, ok);
  return ok;
}

export function detectOrchestrators(options: OrchestratorDetectionOptions = {}): readonly OrchestratorStatus[] {
  const { env = process.env, platform = process.platform } = options;
  const nativePlatform = platform === process.platform;
  const home = resolve(options.homeDir ?? (env.HOME || homedir()));
  const windows = platform === 'win32';
  const separator = windows ? ';' : delimiter;
  const searchPath = env.PATH ?? (windows ? env.Path : undefined) ?? '';
  const seenDirs = new Set<string>();
  const paths: { readonly raw: string; readonly resolved: string }[] = [];
  for (const raw of searchPath.split(separator)) {
    if (!raw) continue;
    const resolved = resolve(raw);
    if (seenDirs.has(resolved)) continue;
    seenDirs.add(resolved);
    paths.push({ raw, resolved });
  }
  const extensions = windows ? (env.PATHEXT ?? env.Pathext ?? '.EXE;.CMD;.BAT').split(';') : [''];
  return ALL_ORCHESTRATORS.map((kind): OrchestratorStatus => {
    const program = programs[kind];
    if (kind === 'orca' && env.ORCA_CLI_COMMAND) {
      const explicit = resolve(env.ORCA_CLI_COMMAND);
      if (isExecutable(explicit)) return { kind, available: true, path: explicit };
    }
    for (const dir of paths) {
      for (const extension of extensions) {
        const candidate = resolve(dir.raw, program + extension);
        if (isSystemOrLiveExecutable(candidate, dir.resolved, nativePlatform)) {
          return { kind, available: true, path: candidate };
        }
      }
    }
    const appName = applications[kind];
    const app = platform === 'darwin' && appName !== undefined
      ? [join(home, 'Applications'), '/Applications'].map((directory) => join(directory, appName + '.app'))
        .find((path) => statSync(path, { throwIfNoEntry: false })?.isDirectory())
      : undefined;
    return app === undefined ? { kind, available: false } : { kind, available: true, path: app };
  });
}

export function formatOrchestratorStatusText(statuses: readonly OrchestratorStatus[]): string {
  return statuses.map((status) =>
    `${status.kind} — ${status.available ? status.path : 'unavailable'}`).join('\n');
}

export interface ExecutionRoute {
  readonly recommendedMode: 'orchestrator-native' | 'harness-native' | 'direct';
  readonly orchestrator: OrchestratorKind;
  readonly activeSession: boolean;
  readonly worktreeOwnership: 'external' | 'vega';
  readonly shellCliDispatch: 'headless-only' | 'cross-agent-fallback' | 'explicit-direct';
  readonly companionSkill?: { readonly name: string; readonly path: string };
  readonly spawn: string;
}

export function executionSpawn(route: Omit<ExecutionRoute, 'spawn'>, cacheRoot: string): string {
  if (route.recommendedMode === 'direct') {
    return 'Use the assigned task worktree for each item. Run the assigned harness with the exact assigned model as a noninteractive command, passing the task via stdin. Collect bounded results in one batch. Get a distinct independent review of each result. If the harness or model is unavailable, stop.';
  }
  if (route.recommendedMode === 'orchestrator-native') {
    if (route.companionSkill !== undefined) {
      return `Read ${route.companionSkill.path}. Start one worker per item with the orchestrator's worker command. The orchestrator creates and owns each worktree. Do not start an agent CLI from a shell in this session.`;
    }
    return `Start one worker per item through ${route.orchestrator}. It creates and owns each worktree. Do not start an agent CLI from a shell in this session.`;
  }
  return `Create one worktree per item: git worktree add -b <branch> "${cacheRoot}/worktrees/items/<id>" <base>. Start one subagent per item with this host's subagent tool and that path as its working directory. Without a subagent tool, build in that worktree yourself and report the item as unverified.`;
}

export type WorkerLaunch = 'auto' | 'direct' | 'orca';

export interface ResolveExecutionRouteOptions {
  readonly orchestrators: readonly OrchestratorStatus[];
  readonly companions?: readonly SkillStatus[];
  readonly env?: NodeJS.ProcessEnv;
  readonly workerLaunch?: WorkerLaunch;
}

function activeSessionOrchestrator(env: NodeJS.ProcessEnv): Exclude<OrchestratorKind, 'git-worktree'> | undefined {
  if (env.ORCA_CLI_COMMAND || env.ORCA_STRUCTURED_SESSION || env.ORCA_TERMINAL_HANDLE || env.ORCA_APP_VERSION) {
    return 'orca';
  }
  return undefined;
}

export function resolveExecutionRoute(options: ResolveExecutionRouteOptions): ExecutionRoute {
  const { orchestrators, companions = [], env = process.env, workerLaunch = 'auto' } = options;
  if (!['auto', 'direct', 'orca'].includes(workerLaunch)) {
    throw new Error(`Invalid workerLaunch: expected 'auto', 'direct', or 'orca'`);
  }
  if (workerLaunch === 'direct') {
    const direct: Omit<ExecutionRoute, 'spawn'> = {
      recommendedMode: 'direct',
      orchestrator: 'git-worktree',
      activeSession: false,
      worktreeOwnership: 'vega',
      shellCliDispatch: 'explicit-direct',
    };
    return { ...direct, spawn: executionSpawn(direct, resolveCacheRoot(env)) };
  }
  const active = activeSessionOrchestrator(env);
  const external = orchestrators.filter(
    (item): item is { readonly kind: Exclude<OrchestratorKind, 'git-worktree'>; readonly available: true; readonly path: string } =>
      item.kind !== 'git-worktree' && item.available,
  );
  const candidates = workerLaunch === 'orca' ? external.filter((item) => item.kind === 'orca') : external;
  const selected = active !== undefined
    ? active
    : candidates[0]?.kind;
  if (workerLaunch === 'orca' && selected !== 'orca') {
    throw new Error("workerLaunch 'orca' requires an active Orca session or an available Orca installation");
  }
  if (selected !== undefined) {
    const companion = selected === 'orca'
      ? companions.find((skill): skill is { readonly name: string; readonly installed: true; readonly path: string } =>
        skill.name === 'orchestration' && skill.installed)
      : undefined;
    const base: Omit<ExecutionRoute, 'spawn'> = {
      recommendedMode: 'orchestrator-native',
      orchestrator: selected,
      activeSession: active === selected,
      worktreeOwnership: 'external',
      shellCliDispatch: 'headless-only',
      ...(companion === undefined ? {} : { companionSkill: { name: companion.name, path: companion.path } }),
    };
    return { ...base, spawn: executionSpawn(base, resolveCacheRoot(env)) };
  }
  const base: Omit<ExecutionRoute, 'spawn'> = {
    recommendedMode: 'harness-native',
    orchestrator: 'git-worktree',
    activeSession: false,
    worktreeOwnership: 'vega',
    shellCliDispatch: 'cross-agent-fallback',
  };
  return { ...base, spawn: executionSpawn(base, resolveCacheRoot(env)) };
}

const integration: Readonly<Record<OrchestratorKind, string>> = {
  'git-worktree': 'Run in the isolated Git worktree.',
  orca: 'Run in the terminal for the Orca worktree.',
  t3: 'Run in the terminal for the T3 thread worktree.',
  conductor: 'Run as a Conductor workspace script.',
  superset: 'Run in the terminal for the Superset workspace.',
  'vibe-kanban': 'Run in the terminal for the Vibe Kanban task worktree.',
};

export function renderOrchestratorIntegration(kind: OrchestratorKind, bin = 'svega'): string {
  const command = /^[\w./-]+$/.test(bin) ? bin : "'" + bin.replaceAll("'", "'\"'\"'") + "'";
  return `# ${kind}\n# ${integration[kind]}\n${command} check`;
}

export interface CreateIsolatedWorktreeOptions {
  readonly repoRoot: string;
  readonly cacheRoot: string;
  readonly jobId: string;
  readonly baseRef?: string;
  readonly branch?: string;
}

export interface IsolatedWorktree {
  readonly repoRoot: string;
  readonly worktreeRoot: string;
  readonly jobId: string;
  readonly branch: string;
  readonly baseSha: string;
}

function containsPath(root: string, path: string): boolean {
  const child = relative(root, path);
  return child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

function comparablePath(path: string): string {
  if (!/^(?:[a-z]:[/\\]|\\\\)/i.test(path)) return path;
  return path.replaceAll('\\', '/').replace(/^[A-Z]:/, (drive) => drive.toLowerCase());
}

export function sameFilesystemPath(left: string, right: string): boolean {
  return comparablePath(left) === comparablePath(right);
}

function canonicalPathSync(path: string, depth = 0): string {
  if (depth > 32) throw new Error(`Symlink loop while resolving ${path}`);
  try {
    return realpathSync(path);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    const stats = lstatSync(path, { throwIfNoEntry: false });
    if (stats?.isSymbolicLink()) {
      const target = readlinkSync(path, 'utf8');
      return canonicalPathSync(resolve(dirname(path), target), depth + 1);
    }
    const parent = dirname(path);
    if (parent === path) return path;
    return join(canonicalPathSync(parent, depth + 1), basename(path));
  }
}

async function worktrees(repoRoot: string): Promise<readonly (readonly string[])[]> {
  const fastRecords = await tryListWorktreeRecordsFast(repoRoot);
  if (fastRecords !== undefined) {
    return fastRecords.map((record) => [
      `worktree ${record.worktreePath}`,
      `HEAD ${record.headSha}`,
      ...(record.branchRef === null ? ['detached'] : [`branch ${record.branchRef}`]),
    ]);
  }
  const result = await execGit(repoRoot, ['worktree', 'list', '--porcelain', '-z']);
  return result.trimEnd().split('\0\0').filter(Boolean).map((record) => record.split('\0'));
}

function nearestExistingDirectory(path: string): string {
  let current = resolve(path);
  for (;;) {
    if (statSync(current, { throwIfNoEntry: false })?.isDirectory()) return current;
    const parent = dirname(current);
    if (parent === current) return current;
    current = parent;
  }
}

function hasDotGitInAncestors(dir: string): boolean {
  let current = resolve(dir);
  for (;;) {
    if (statSync(join(current, '.git'), { throwIfNoEntry: false }) !== undefined) return true;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

async function gitCommonDir(dir: string): Promise<string> {
  const localDirs = await resolveLocalGitDirs(dir);
  if (localDirs !== undefined) return localDirs.commonDir;
  const raw = (await execGit(dir, ['rev-parse', '--git-common-dir'])).trim();
  return canonicalPathSync(resolve(dir, raw));
}

async function assertPathOutsideRepoWorktrees(
  repoRoot: string,
  repoCommonDir: string,
  cacheRoot: string,
  targetPath: string,
): Promise<void> {
  if (!containsPath(cacheRoot, targetPath) || containsPath(repoRoot, targetPath)) {
    throw new Error('The worktree cache must be inside the cache root and outside the source repository worktrees');
  }
  const ancestor = nearestExistingDirectory(targetPath);
  const env = ambientEnv();
  if (!env.GIT_DIR && !env.GIT_COMMON_DIR && (gitWorktreeRootSync(ancestor) === '' || !hasDotGitInAncestors(ancestor))) {
    return;
  }
  const ancestorCommonDir = await gitCommonDir(ancestor).catch(() => undefined);
  if (ancestorCommonDir !== undefined && sameFilesystemPath(ancestorCommonDir, repoCommonDir)) {
    throw new Error('The worktree cache must be inside the cache root and outside the source repository worktrees');
  }
}

async function withGitWorktreeLock<T>(locksDir: string, fn: () => Promise<T>): Promise<T> {
  const lock = await acquireWorkLockWithRetry(locksDir, 'git-worktree', 30_000);
  try {
    return await fn();
  } finally {
    await releaseLock(lock);
  }
}

export async function createIsolatedWorktree(options: CreateIsolatedWorktreeOptions): Promise<IsolatedWorktree> {
  const { jobId, baseRef = 'HEAD' } = options;
  if (!/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(jobId)) throw new Error(`Invalid worktree job ID: ${jobId}`);
  const repoRoot = realpathSync(await gitWorktreeRoot(options.repoRoot));
  const repoCommonDir = await gitCommonDir(repoRoot);
  const cacheRoot = canonicalPathSync(resolve(options.cacheRoot));
  const directory = canonicalPathSync(join(cacheRoot, 'worktrees'));
  const locksDir = canonicalPathSync(join(cacheRoot, 'locks'));
  await assertPathOutsideRepoWorktrees(repoRoot, repoCommonDir, cacheRoot, directory);
  await assertPathOutsideRepoWorktrees(repoRoot, repoCommonDir, cacheRoot, locksDir);

  return withGitWorktreeLock(locksDir, async () => {
    const existing = await worktrees(repoRoot);
    if (existing.some(([entry]) =>
      entry?.startsWith('worktree ')
      && (containsPath(entry.slice('worktree '.length), directory)
        || containsPath(entry.slice('worktree '.length), locksDir)))) {
      throw new Error('The worktree cache must be inside the cache root and outside the source repository worktrees');
    }

    const worktreeRoot = join(directory, jobId);
    const requestedBranch = options.branch?.trim();
    if (options.branch !== undefined) {
      if (!requestedBranch) throw new Error('Branch name must not be empty');
      if (!isSimpleValidBranchName(requestedBranch)) {
        await execGit(repoRoot, ['check-ref-format', '--branch', requestedBranch]);
      }
    }
    const branch = requestedBranch ?? `svega/${jobId}`;
    const fastBase = await tryResolveLooseCommit(repoRoot, baseRef);
    const baseSha = typeof fastBase === 'string'
      ? fastBase
      : (await execGit(repoRoot, ['rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`])).trim();
    await ensureDir(directory);
    const ref = `refs/heads/${branch}`;
    const fastRefSha = requestedBranch === undefined ? null : await tryResolveLooseCommit(repoRoot, ref);
    const branchExists = requestedBranch !== undefined && (
      typeof fastRefSha === 'string'
        ? true
        : fastRefSha === null
          ? false
          : (await execGit(repoRoot, ['for-each-ref', '--format=%(refname)', '--', ref])).split('\n').includes(ref)
    );
    if (branchExists) {
      const fastAnc = typeof fastRefSha === 'string'
        ? await tryIsLooseCommitAncestor(repoRoot, baseSha, fastRefSha)
        : undefined;
      if (fastAnc === false) {
        await execGit(repoRoot, ['merge-base', '--is-ancestor', baseSha, ref]);
      } else if (fastAnc === undefined) {
        await execGit(repoRoot, ['merge-base', '--is-ancestor', baseSha, ref]);
      }
      if (!await tryAddLinkedWorktreeInProcess(repoRoot, worktreeRoot, branch, baseSha, { existingBranch: true })) {
        await execGit(repoRoot, [
          '-c', 'core.hooksPath=/dev/null', '-c', 'submodule.recurse=false',
          'worktree', 'add', '--', worktreeRoot, branch,
        ]);
      }
    } else {
      if (requestedBranch === undefined) {
        const existingCheck = await tryResolveLooseCommit(repoRoot, ref);
        if (typeof existingCheck === 'string' || lstatSync(worktreeRoot, { throwIfNoEntry: false }) !== undefined) {
          throw new Error(`Worktree or branch already exists for job ${jobId}`);
        }
      }
      if (!await tryAddLinkedWorktreeInProcess(repoRoot, worktreeRoot, branch, baseSha)) {
        await execGit(repoRoot, [
          '-c', 'core.hooksPath=/dev/null', '-c', 'submodule.recurse=false',
          'worktree', 'add', '--no-track', '-b', branch, '--', worktreeRoot, baseSha,
        ]);
      }
    }
    return { repoRoot, worktreeRoot, jobId, branch, baseSha };
  });
}

export async function removeIsolatedWorktree(
  handle: IsolatedWorktree,
  { deleteBranch = false, expectedHeadSha }: { readonly deleteBranch?: boolean; readonly expectedHeadSha?: string } = {},
): Promise<void> {
  const { worktreeRoot, branch } = handle;
  const repoRoot = realpathSync(await gitWorktreeRoot(handle.repoRoot));
  const repoCommonDir = await gitCommonDir(repoRoot);
  const cacheRoot = canonicalPathSync(dirname(dirname(worktreeRoot)));
  const locksDir = canonicalPathSync(join(cacheRoot, 'locks'));
  await assertPathOutsideRepoWorktrees(repoRoot, repoCommonDir, cacheRoot, locksDir);
  return withGitWorktreeLock(locksDir, async () => {
    const registered = (await worktrees(repoRoot)).find(([entry]) =>
      entry?.startsWith('worktree ') && sameFilesystemPath(entry.slice('worktree '.length), worktreeRoot));
    const ref = `refs/heads/${branch}`;
    if (registered !== undefined) {
      if (!registered.includes(`branch ${ref}`)) throw new Error(`Git worktree ${worktreeRoot} no longer uses ${branch}`);
      if (expectedHeadSha !== undefined && !registered.includes(`HEAD ${expectedHeadSha}`)) {
        throw new Error(`Git worktree ${worktreeRoot} is no longer at ${expectedHeadSha}`);
      }
      if (!await tryRemoveLinkedWorktreeInProcess(repoRoot, worktreeRoot, { force: false })) {
        if (await tryIsWorktreeCleanAtHead(worktreeRoot) === false) {
          throw new Error(`fatal: '${worktreeRoot}' contains modified or untracked files, use --force to delete it`);
        }
        await execGit(repoRoot, ['worktree', 'remove', '--', worktreeRoot]);
      }
    }
    if (!deleteBranch) return;
    if (await trySafeDeleteLooseBranchInProcess(repoRoot, branch)) return;
    const refs = await execGit(repoRoot, ['for-each-ref', '--format=%(refname)', '--', ref]);
    if (refs.split('\n').includes(ref)) await execGit(repoRoot, ['branch', '-d', '--', branch]);
  });
}
