import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, statSync } from 'node:fs';
import { copyFile, lstat, mkdtemp, open, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { formatAgentFixFeedback } from '../core/agent-fix-feedback.js';
import { buildHarnessCommand, isAgentEffort, isAgentHarness, routeJobs } from '../core/agent-router.js';
import type { AgentJobSpec, AgentRoutingConfig, AgentTarget, HarnessCommandSpec, RoutingOverrides } from '../core/agent-router.js';
import { ensureDir, readJsonIfExists, resolveCacheRoot, writeJsonAtomic } from '../core/cache.js';
import { hasExercisingCheck } from '../core/check-evidence.js';
import { resolveRepoExtensions, type ExtensionsConfig } from '../core/extensions.js';
import {
  execGit, gitWorktreeRoot, resolveLocalGitDirs, tryAddLinkedWorktreeInProcess, tryCommitAllLooseSync,
  tryDiffLooseTreeNumstat, tryIsLooseCommitAncestor, tryIsWorktreeCleanAtHead, tryReadLooseCommitTree,
  tryRemoveLinkedWorktreeInProcess, tryResolveLooseCommit, tryResolveSymbolicRef,
  tryWriteSnapshotTreeAndIndexInProcess, tryWriteSnapshotTreeInProcess,
} from '../core/git.js';
import { acquireLock, releaseLock } from '../core/lock.js';
import { withQueuedLock } from '../core/lock-queue.js';
import { appendOutcomeTrail, readOutcomeTrail } from '../core/outcome-trail.js';
import type { TrailEntry } from '../core/outcome-trail.js';
import { matchesPolicyPattern } from '../core/policy-pack.js';
import { isDocumentationOnly } from '../core/risk-policy.js';
import { evaluateTaskScope } from '../core/scope-budget.js';
import { ambientEnv } from '../core/signing-env.js';
import { partitionTaskWaves } from '../core/task-wave-planner.js';
import type { GateReport, PackOrigin, PstackState, ResolvedPolicySet, SkillExtensionDefinition, TestExecutionEvidence, TestExecutionStatus, TestRunMode, TestRunResult, TrustStatus, WithOrigin, WorkflowHookDefinition } from '../types.js';
import { readMissionTestReport, type MissionTestReading } from './mission-test-report.js';
import { classifyTestExecution } from './test-evidence.js';
import { withoutReceiptSigningKeys } from './generic.js';

export type MissionExecutionMode = 'harness-native' | 'orchestrator-native' | 'headless';
export type BranchRetention = 'verified-only' | 'all' | 'none';
export type WorktreeOwnership = 'vega' | 'external';

export type MissionGateCommand =
  | { readonly kind: 'check' }
  | { readonly kind: 'test'; readonly mode: TestRunMode; readonly requireConfigured?: boolean }
  | { readonly kind: 'workflow'; readonly id: string; readonly stage: 'post-build' | 'pre-pr'; readonly command: string };

type PlannedWorkflow = Extract<MissionGateCommand, { readonly kind: 'workflow' }>;

export interface PreparedMissionJob {
  readonly jobId: string;
  readonly branchName: string;
  readonly worktreePath: string;
  readonly worktreeOwnership?: WorktreeOwnership;
  readonly baseSha: string;
  readonly dependsOn?: readonly string[];
  readonly builderTarget: AgentTarget;
  readonly verifierTarget: AgentTarget;
  readonly builderPrompt: string;
  readonly verifierPrompt: string;
  readonly gateCommands: readonly MissionGateCommand[];
}

export interface PreparedMissionRun {
  readonly runId: string;
  readonly repoRoot: string;
  readonly createdAt: string;
  readonly executionMode: MissionExecutionMode;
  readonly keepBranches: BranchRetention;
  readonly jobs: readonly PreparedMissionJob[];
}

export interface PrepareMissionOptions {
  readonly repoRoot: string;
  readonly cacheRoot?: string;
  readonly jobs: readonly AgentJobSpec[];
  readonly routing: AgentRoutingConfig;
  readonly routingOverrides?: RoutingOverrides;
  readonly builderTarget?: AgentTarget;
  readonly verifierTarget?: AgentTarget;
  readonly requireDistinctVerifier?: boolean;
  readonly executionMode?: MissionExecutionMode;
  readonly keepBranches?: BranchRetention;
  readonly baseRef?: string;
  readonly policy?: ResolvedPolicySet;
  readonly resolveJobPolicy?: (worktreePath: string) => Promise<ResolvedPolicySet>;
  readonly extensions?: Pick<ExtensionsConfig, 'skills' | 'conventions'>;
  readonly pstackState?: PstackState;
  readonly testMode?: TestRunMode;
  readonly skillRoot?: string;
}

function isWithin(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function registeredWorktreePaths(repoRoot: string): Promise<string[]> {
  const localDirs = await resolveLocalGitDirs(repoRoot);
  if (localDirs !== undefined && basename(localDirs.commonDir) === '.git') {
    const cfg = await readFile(join(localDirs.commonDir, 'config'), 'utf8').catch(() => '');
    if (cfg !== '' && !/\[(?:include|includeIf)\b/i.test(cfg) && /^\s*bare\s*=\s*false\s*$/im.test(cfg)) {
      const primary = dirname(localDirs.commonDir);
      if (statSync(join(primary, '.git'), { throwIfNoEntry: false })?.isDirectory()) {
        const wtBase = join(localDirs.commonDir, 'worktrees');
        const entries = await readdir(wtBase, { withFileTypes: true }).catch(() => undefined);
        if (entries === undefined) return [normalize(primary)];
        const paths = [normalize(primary)];
        let clean = true;
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          const raw = await readFile(join(wtBase, entry.name, 'gitdir'), 'utf8').catch(() => undefined);
          if (!raw) { clean = false; break; }
          const resolved = resolve(wtBase, entry.name, raw.replace(/\r?\n$/, ''));
          paths.push(normalize(basename(resolved) === '.git' ? dirname(resolved) : resolved));
        }
        if (clean) return paths;
      }
    }
  }
  const worktrees = await execGit(repoRoot, ['worktree', 'list', '--porcelain', '-z']);
  return worktrees.split('\0').filter((item) => item.startsWith('worktree ')).map((item) => normalize(item.slice(9)));
}

async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if (!hasErrorCode(error, 'ENOENT')) throw error;
    return join(await canonicalPath(dirname(path)), basename(path));
  }
}

function hasErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

async function assertCacheDirectory(directory: string, inspected?: Set<string>): Promise<void> {
  if (await canonicalPath(directory) !== directory) throw new Error(`Redirected mission cache directory: ${directory}`);
  for (let ancestor = directory; !inspected?.has(ancestor); ancestor = dirname(ancestor)) {
    inspected?.add(ancestor);
    try {
      await lstat(join(ancestor, '.git'));
      throw new Error(`Mission cache directory must be outside Git worktrees: ${directory}`);
    } catch (error) {
      if (!hasErrorCode(error, 'ENOENT')) throw error;
    }
    if (ancestor === dirname(ancestor)) break;
  }
}

async function withRepositoryWorktrees<T>(cacheRoot: string, repoRoot: string, use: () => Promise<T>): Promise<T> {
  const directory = join(cacheRoot, 'locks', 'mission-worktrees');
  await assertCacheDirectory(directory);
  const localDirs = await resolveLocalGitDirs(repoRoot);
  const commonDir = localDirs !== undefined
    ? localDirs.commonDir
    : await realpath((await execGit(repoRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trimEnd());
  const name = createHash('sha256').update(commonDir).digest('hex');
  return withQueuedLock(directory, name, use);
}

function manifestPath(cacheRoot: string, runId: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/i.test(runId)) throw new Error(`Invalid mission run ID: ${runId}`);
  return join(cacheRoot, 'runs', `${runId}.json`);
}

function jobPaths(cacheRoot: string, runId: string, index: number) {
  const name = `job-${index + 1}`;
  return {
    branchName: `svega/mission/${runId}/${name}`,
    worktreePath: join(cacheRoot, 'worktrees', 'mission', runId, name),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTestMode(value: unknown): value is TestRunMode {
  return typeof value === 'string' && value.trim().length > 0;
}

function isGateCommand(value: unknown): value is MissionGateCommand {
  return isRecord(value) && (value.kind === 'check' || (value.kind === 'test' && isTestMode(value.mode)
    && (value.requireConfigured === undefined || typeof value.requireConfigured === 'boolean'))
    || (value.kind === 'workflow' && typeof value.id === 'string' && typeof value.command === 'string'
      && (value.stage === 'post-build' || value.stage === 'pre-pr')));
}

function isAgentTarget(value: unknown): value is AgentTarget {
  return isRecord(value) && typeof value.id === 'string' && isAgentHarness(value.harness)
    && (value.model === undefined || typeof value.model === 'string')
    && (value.effort === undefined || isAgentEffort(value.effort))
    && (value.costTier === undefined || value.costTier === 'low' || value.costTier === 'medium' || value.costTier === 'high');
}

function isPreparedJob(value: unknown): value is PreparedMissionJob {
  return isRecord(value) && typeof value.jobId === 'string' && Boolean(value.jobId.trim())
    && typeof value.branchName === 'string' && typeof value.worktreePath === 'string'
    && (value.worktreeOwnership === undefined || value.worktreeOwnership === 'vega' || value.worktreeOwnership === 'external')
    && typeof value.baseSha === 'string' && /^(?:[a-f\d]{40}|[a-f\d]{64})$/.test(value.baseSha)
    && (value.dependsOn === undefined || isStringArray(value.dependsOn))
    && typeof value.builderPrompt === 'string' && typeof value.verifierPrompt === 'string'
    && isAgentTarget(value.builderTarget) && isAgentTarget(value.verifierTarget)
    && Array.isArray(value.gateCommands) && value.gateCommands.every(isGateCommand)
    && value.gateCommands[0]?.kind === 'check';
}

function isExecutionMode(value: unknown): value is MissionExecutionMode {
  return value === 'headless' || value === 'harness-native' || value === 'orchestrator-native';
}

function isBranchRetention(value: unknown): value is BranchRetention {
  return value === 'verified-only' || value === 'all' || value === 'none';
}

export async function loadPreparedMissionRun(cacheRoot: string, runId: string): Promise<PreparedMissionRun> {
  const root = await canonicalPath(resolve(cacheRoot));
  const path = manifestPath(root, runId);
  const value = await readJsonIfExists(path);
  if (value === undefined) throw new Error(`Mission run not found: ${runId}`);
  if (!isRecord(value) || value.runId !== runId || typeof value.repoRoot !== 'string' || !isAbsolute(value.repoRoot)
    || typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt))
    || !isExecutionMode(value.executionMode) || !isBranchRetention(value.keepBranches)
    || !Array.isArray(value.jobs) || !value.jobs.every(isPreparedJob)) throw new Error(`Invalid mission manifest: ${path}`);
  const { repoRoot, createdAt, executionMode, keepBranches, jobs } = value;
  if (new Set(jobs.map(({ jobId }) => jobId)).size !== jobs.length || jobs.some((job, index) => {
    if (job.worktreeOwnership === 'external') {
      return executionMode === 'headless' || !job.branchName.trim() || !isAbsolute(job.worktreePath)
        || isWithin(job.worktreePath, root);
    }
    const { branchName, worktreePath } = jobPaths(root, runId, index);
    return job.branchName !== branchName || job.worktreePath !== worktreePath || isWithin(worktreePath, repoRoot);
  })) throw new Error(`Invalid job paths or IDs in mission manifest: ${path}`);
  return { runId, repoRoot, createdAt, executionMode, keepBranches, jobs };
}

const procedureExcerptBytes = 8 * 1024;
const procedureGuidance = [
  'Follow explicit user instructions and locked governance rules.',
  'Among instructions of equal authority, target repository conventions take precedence over generic external style advice.',
  'Apply required skills and use optional skills only when relevant to this job and stage.',
  'Report any missing or unreadable required procedure as missing and leave it incomplete.',
];

interface ProcedureLocation {
  readonly root: string;
  readonly path: string;
  readonly worktreeBoundary?: string;
}

async function procedureExcerpt({ root, path, worktreeBoundary }: ProcedureLocation): Promise<string | undefined> {
  if (!isWithin(path, root)) return undefined;
  try {
    const realRoot = await realpath(root);
    if (worktreeBoundary !== undefined && !isWithin(realRoot, worktreeBoundary)) return undefined;
    const file = await realpath(path);
    if (!isWithin(file, realRoot)) return undefined;
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await handle.stat()).isFile()) return undefined;
      const buffer = Buffer.alloc(procedureExcerptBytes + 1);
      const { bytesRead } = await handle.read(buffer);
      const excerpt = buffer.toString('utf8', 0, Math.min(bytesRead, procedureExcerptBytes)).trim();
      return bytesRead > procedureExcerptBytes ? `${excerpt}\n[Excerpt truncated]` : excerpt;
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

interface MissionProcedure<T extends SkillExtensionDefinition = SkillExtensionDefinition> {
  readonly definition: T;
  readonly origin?: PackOrigin;
}

interface ProcedureRoots {
  readonly repoRoot: string;
  readonly worktreePath: string;
}

function procedureLocation({ definition, origin }: MissionProcedure, roots: ProcedureRoots): ProcedureLocation | undefined {
  const { repoRoot, worktreePath } = roots;
  const packDir = origin?.packDir;
  const sourceRoot = resolve(packDir ?? repoRoot);
  const repoOverlay = origin?.scope === 'repo' && origin.source === 'repo:overlay';
  const path = resolve(sourceRoot, definition.path);
  const sourcePath = repoOverlay && sourceRoot === worktreePath && isWithin(path, repoRoot)
    ? resolve(worktreePath, relative(repoRoot, path)) : path;
  if (!isWithin(sourcePath, sourceRoot)) return undefined;
  const root = packDir === undefined || (repoOverlay && sourceRoot === repoRoot) ? worktreePath : sourceRoot;
  return { root, path: resolve(root, relative(sourceRoot, sourcePath)),
    ...(isWithin(root, worktreePath) ? { worktreeBoundary: worktreePath } : {}) };
}

async function renderProcedure(
  procedure: MissionProcedure, roots: ProcedureRoots, kind: 'Convention' | 'Skill', includeExcerpt = true,
): Promise<string> {
  const { id, stage, description, required } = procedure.definition;
  const requirement = kind === 'Skill' ? (required ? ', required' : ', optional') : '';
  const label = `${kind} ${id} [${stage}${requirement}]${description ? ` (${description})` : ''}`;
  const location = procedureLocation(procedure, roots);
  const excerpt = location === undefined ? undefined : await procedureExcerpt(location);
  if (location === undefined || excerpt === undefined) return `${label}: missing or unreadable`;
  return `${label}: ${location.path}${includeExcerpt && excerpt ? `\n\n${excerpt}` : ''}`;
}

function skillAudience(skill: SkillExtensionDefinition): 'builder' | 'verifier' | 'both' | 'candidate' | undefined {
  if (skill.stage === 'scout') return undefined;
  if (skill.stage === 'pre-build') return 'builder';
  if (skill.stage === 'post-build' || skill.stage === 'pre-pr') return 'verifier';
  if (!('name' in skill) || typeof skill.name !== 'string') return 'both';
  const name = skill.name.toLowerCase();
  if (/(^|[-_.])(?:code[-_.]?)?(?:review|verify|verification)($|[-_.])/.test(name)) return 'verifier';
  if (/(^|[-_.])(?:build|clean[-_.]?up|implement|implementation)($|[-_.])/.test(name)) return 'builder';
  return 'candidate';
}

function matchesMissionRepo(repoRoot: string, repoMatch: string | undefined): boolean {
  return repoMatch === undefined || matchesPolicyPattern(repoMatch, repoRoot) || matchesPolicyPattern(repoMatch, basename(repoRoot));
}

function missionProcedures<T extends SkillExtensionDefinition>(
  repoRoot: string, extensions: readonly T[] = [], policy: readonly WithOrigin<T>[] = [],
): MissionProcedure<T>[] {
  return [
    ...extensions.map((definition) => ({ definition })),
    ...policy.filter(({ repoMatch }) => matchesMissionRepo(repoRoot, repoMatch))
      .map((definition) => ({ definition, origin: definition.origin })),
  ];
}

async function preparedPrompts(job: AgentJobSpec, options: PrepareMissionOptions, policy: ResolvedPolicySet | undefined, roots: ProcedureRoots, focus: string) {
  const { repoRoot, worktreePath } = roots;
  const task = job.prompt ?? job.id;
  const extensions = resolveRepoExtensions(worktreePath, {
    version: 1, workflows: [], skills: [], conventions: [], ...options.extensions,
  }, repoRoot);
  const conventions = [];
  for (const convention of missionProcedures(repoRoot, extensions.conventions, policy?.conventions)) {
    conventions.push({ stage: convention.definition.stage, text: await renderProcedure(convention, roots, 'Convention') });
  }
  const builderSkills: string[] = [];
  const verifierSkills: string[] = [];
  for (const skill of missionProcedures(repoRoot, extensions.skills, policy?.skills)) {
    const audience = skillAudience(skill.definition);
    if (audience === undefined) continue;
    const text = await renderProcedure(skill, roots, 'Skill', audience !== 'candidate');
    if (audience !== 'verifier') builderSkills.push(text);
    if (audience !== 'builder') verifierSkills.push(text);
  }
  const criteria = (policy?.reviewCriteria ?? []).map(({ id, title, description, severity }) =>
    `- [${severity}] ${title} (${id}): ${description}`);
  const pstackLine = options.pstackState?.enabled
    ? (options.pstackState.skillPath
      ? `pstack is enabled. Read ${options.pstackState.skillPath} and follow it for how to work.`
      : 'pstack is enabled. Follow its build and verification guidance when available.')
    : (options.skillRoot
      ? `pstack is disabled. Read ${join(options.skillRoot, 'discipline.md')} and follow it for how to work.`
      : 'pstack is disabled. Follow repository conventions and the mission gate.');
  const builderPrompt = [
    options.skillRoot ? `Read ${join(options.skillRoot, 'worker.md')} before anything else. You are the builder.` : '',
    `Implement job ${job.id} in ${worktreePath}.`, `Task: ${task}`, focus,
    'Make the smallest change that fulfills the task. Leave the changes in this worktree for verification and finalization.',
    'Keep edits inside this worktree. Do not push or open a pull request.',
    pstackLine,
    ...procedureGuidance,
    ...builderSkills,
    ...conventions.filter(({ stage }) => stage !== 'pre-pr').map(({ text }) => text),
  ].filter(Boolean).join('\n\n');
  const verifierPrompt = [
    options.skillRoot ? `Read ${join(options.skillRoot, 'worker.md')} before anything else. You are the verifier.` : '',
    `Independently review job ${job.id} in ${worktreePath}.`, `Task: ${task}`, focus,
    'Inspect the diff and the mission gate evidence. Keep the worktree read-only. Exercise the change through its real entry point: run the command a user or caller runs, not only the unit tests. Flag unmet blocking criteria and unintended changes.',
    ...procedureGuidance,
    ...verifierSkills,
    ...conventions.map(({ text }) => text),
    ...criteria,
    'Cite concrete evidence from the diff or gate results for applied repository procedures and convention compliance in your summary.',
    'Return a JSON object with verdict ("approve" or "reject"), summary, and an array of blockingReasons. In the summary, give for each behavior you exercised: command, expected, observed. If the change has no runnable entry point, say so and name the evidence you used.',
  ].filter(Boolean).join('\n\n');
  return { builderPrompt, verifierPrompt };
}

function requiredWorkflows(repoRoot: string, definitions: readonly WorkflowHookDefinition[]): PlannedWorkflow[] {
  const workflows: PlannedWorkflow[] = [];
  for (const { id, stage, command, required, repoMatch } of definitions) {
    if (!required || stage === 'pre-build' || !matchesMissionRepo(repoRoot, repoMatch)) continue;
    workflows.push({ kind: 'workflow', id, stage, command });
  }
  return workflows;
}

function selectMissionVerifier(options: PrepareMissionOptions, builder: AgentTarget, reviewer: AgentTarget): AgentTarget {
  if (builder.id !== reviewer.id) return reviewer;
  const { strategy, targets } = options.routing;
  const roles = strategy.kind === 'by-role' ? strategy.roles : undefined;
  if (options.verifierTarget === undefined && (roles?.review !== builder.id || options.requireDistinctVerifier)) {
    const alternate = targets.find(({ id }) => id !== builder.id && id === roles?.verify)
      ?? targets.find(({ id }) => id !== builder.id);
    if (alternate !== undefined) return alternate;
  }
  if (options.requireDistinctVerifier) {
    throw new Error('Mission preparation requires an independent verifier distinct from the builder. Add a second agent target (svega agents list), or pass --allow-same-verifier.');
  }
  return reviewer;
}

async function resolveExternalJobWorktree(
  repoRoot: string, requestedWorktree: string, baseSha: string, jobId: string,
): Promise<{ readonly branchName: string; readonly worktreePath: string; readonly worktreeOwnership: 'external' }> {
  const worktreePath = await realpath(resolve(repoRoot, requestedWorktree));
  const worktreeRoot = await realpath(await gitWorktreeRoot(worktreePath));
  if (worktreeRoot !== worktreePath) throw new Error(`External mission worktree must be a Git worktree root: ${requestedWorktree}`);
  const [fastRepoDirs, fastJobDirs, fastBranch] = await Promise.all([
    resolveLocalGitDirs(repoRoot),
    resolveLocalGitDirs(worktreePath),
    tryResolveSymbolicRef(worktreePath, 'HEAD'),
  ]);
  const canonicalCommonDir = async (root: string, dirs: typeof fastRepoDirs) => realpath(dirs?.commonDir
    ?? (await execGit(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trimEnd());
  const [repoCommon, jobCommon, ref] = await Promise.all([
    canonicalCommonDir(repoRoot, fastRepoDirs),
    canonicalCommonDir(worktreePath, fastJobDirs),
    fastBranch === null
      ? Promise.resolve('')
      : typeof fastBranch === 'string'
        ? Promise.resolve(fastBranch)
        : execGit(worktreePath, ['symbolic-ref', '--quiet', 'HEAD']).then((v) => v.trimEnd(), () => ''),
  ]);
  if (repoCommon !== jobCommon) {
    throw new Error(`External mission worktree belongs to a different repository: ${requestedWorktree}`);
  }
  if (!ref.startsWith('refs/heads/')) {
    throw new Error(`External mission worktree for job ${jobId} must be checked out on a branch`);
  }
  const fastHead = await tryResolveLooseCommit(worktreePath, 'HEAD');
  const fastAnc = typeof fastHead === 'string' ? await tryIsLooseCommitAncestor(worktreePath, baseSha, fastHead) : undefined;
  if (fastAnc === false || (fastAnc !== true && await execGit(worktreePath, ['merge-base', '--is-ancestor', baseSha, 'HEAD']).then(() => false, () => true))) {
    await execGit(worktreePath, ['merge-base', '--is-ancestor', baseSha, 'HEAD']);
  }
  return { branchName: ref.slice('refs/heads/'.length), worktreePath, worktreeOwnership: 'external' };
}

export async function prepareMission(options: PrepareMissionOptions): Promise<PreparedMissionRun> {
  const { executionMode = 'headless', keepBranches = 'verified-only', baseRef = 'HEAD', routing, jobs } = options;
  if (!isExecutionMode(executionMode) || !isBranchRetention(keepBranches)) throw new Error('Invalid mission mode or branch retention');
  if (jobs.some(({ id }) => !id.trim()) || new Set(jobs.map(({ id }) => id)).size !== jobs.length) throw new Error('Invalid or duplicate mission job ID');
  if (executionMode === 'headless' && jobs.some(({ worktree }) => worktree !== undefined)) {
    throw new Error('External worktrees are not supported in headless mission execution');
  }
  const native = executionMode !== 'headless';
  if (native) partitionTaskWaves(jobs.map(({ id, dependsOn = [] }) => ({ id, dependsOn })));
  const repoRoot = await realpath(await gitWorktreeRoot(options.repoRoot));
  const cacheRoot = await canonicalPath(resolve(options.cacheRoot ?? resolveCacheRoot()));
  const runId = randomUUID();
  const worktreeDir = dirname(jobPaths(cacheRoot, runId, 0).worktreePath);
  const path = manifestPath(cacheRoot, runId);
  const inspected = new Set<string>();
  await Promise.all([assertCacheDirectory(worktreeDir, inspected), assertCacheDirectory(dirname(path), inspected)]);
  const fastBase = await tryResolveLooseCommit(repoRoot, baseRef);
  const baseSha = typeof fastBase === 'string'
    ? fastBase
    : (await execGit(repoRoot, ['rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`])).trim();
  const builders = options.builderTarget ? jobs.map((job) => ({ job, target: options.builderTarget }))
    : routeJobs(routing, jobs, options.routingOverrides);
  const reviewers = options.verifierTarget ? jobs.map(() => options.verifierTarget)
    : routeJobs(routing, jobs.map((job) => ({ ...job, role: 'review' }))).map(({ target }) => target);
  const preparedJobs: PreparedMissionJob[] = [];
  const created: ReturnType<typeof jobPaths>[] = [];
  if (jobs.some(({ worktree }) => worktree === undefined)) await ensureDir(worktreeDir);
  return withRepositoryWorktrees(cacheRoot, repoRoot, async () => {
    try {
      for (const [index, { job, target }] of builders.entries()) {
        const reviewer = reviewers[index];
        if (target === undefined || reviewer === undefined) throw new Error(`Missing mission target for ${job.id}`);
        const verifierTarget = selectMissionVerifier(options, target, reviewer);
        const sourceCwd = await realpath(resolve(repoRoot, job.cwd ?? '.'));
        if (!isWithin(sourceCwd, repoRoot)) throw new Error(`Mission job ${job.id} cwd is outside the repository`);
        const folder = relative(repoRoot, sourceCwd);
        let jobLocation: { readonly branchName: string; readonly worktreePath: string; readonly worktreeOwnership: WorktreeOwnership };
        if (job.worktree !== undefined) {
          jobLocation = await resolveExternalJobWorktree(repoRoot, job.worktree, baseSha, job.id);
        } else {
          const paths = jobPaths(cacheRoot, runId, index);
          await ensureDir(dirname(paths.worktreePath));
          if (!await tryAddLinkedWorktreeInProcess(repoRoot, paths.worktreePath, paths.branchName, baseSha)) {
            await execGit(repoRoot, ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '-b', paths.branchName, paths.worktreePath, baseSha]);
          }
          created.push(paths);
          jobLocation = { ...paths, worktreeOwnership: 'vega' };
        }
        const policy = await options.resolveJobPolicy?.(jobLocation.worktreePath) ?? options.policy;
        const gateCommands: MissionGateCommand[] = [{ kind: 'check' }];
        const mode = options.testMode ?? (policy?.tests.unit === undefined ? undefined : 'unit');
        if (mode !== undefined) {
          gateCommands.push({ kind: 'test', mode, requireConfigured: Object.hasOwn(policy?.tests ?? {}, mode) });
        }
        gateCommands.push(...requiredWorkflows(repoRoot, policy?.workflows ?? []));
        preparedJobs.push({
          jobId: job.id, ...jobLocation, baseSha, builderTarget: target, verifierTarget,
          ...(native && job.dependsOn !== undefined ? { dependsOn: job.dependsOn } : {}),
          ...await preparedPrompts(job, options, policy, { repoRoot, worktreePath: jobLocation.worktreePath }, folder ? `Focus on ${folder} within the worktree.` : ''),
          gateCommands,
        });
      }
      const run: PreparedMissionRun = { runId, repoRoot, createdAt: new Date().toISOString(), executionMode, keepBranches, jobs: preparedJobs };
      await writeJsonAtomic(path, run);
      return run;
    } catch (error) {
      const failures: unknown[] = [];
      for (const { branchName, worktreePath } of created) {
        try {
          await execGit(repoRoot, ['worktree', 'remove', '--force', '--', worktreePath]);
          await execGit(repoRoot, ['branch', '-D', '--', branchName]);
        } catch (cause) {
          failures.push(cause);
        }
      }
      if (failures.length) throw new AggregateError([error, ...failures], 'Mission preparation and worktree rollback failed');
      throw error;
    }
  });
}

interface CommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

type MissionCommandExecutor = (command: HarnessCommandSpec & { readonly env?: NodeJS.ProcessEnv }) => Promise<CommandResult>;

interface MissionJobKey {
  readonly cacheRoot: string;
  readonly runId: string;
  readonly jobId: string;
}

export interface MissionGateOptions extends MissionJobKey {
  readonly svegaBin?: string;
  readonly svegaArgs?: readonly string[];
  readonly executor?: MissionCommandExecutor;
  readonly gateVerifier?: (input: { readonly jobId: string; readonly worktreePath: string; readonly baseSha: string }) =>
    Promise<{ readonly passed: boolean; readonly summary?: string; readonly checks?: GateReport['checks'] }>;
  readonly runTestMode?: (worktreePath: string, mode: TestRunMode, requireConfigured?: boolean) =>
    Promise<(Pick<TestRunResult, 'exitCode' | 'stdout' | 'stderr'> | TestRunResult) | undefined>;
  readonly postCheckWorkflows?: readonly WorkflowHookDefinition[];
  readonly trustStatus?: TrustStatus;
  readonly authorizeWorkflows?: (job: PreparedMissionJob, workflows: readonly PlannedWorkflow[]) => Promise<TrustStatus>;
}

export interface MissionGateCheck {
  readonly id: string;
  readonly status: 'pass' | 'fail' | 'blocked';
  readonly command?: HarnessCommandSpec;
  readonly exitCode?: number;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly summary?: string;
  readonly results?: GateReport['checks'];
}

export interface MissionDiffSummary {
  readonly baseSha: string;
  readonly changedFiles: readonly string[];
  readonly addedLines: number;
}

export interface MissionGateOutcome {
  readonly runId: string;
  readonly jobId: string;
  readonly status: 'pass' | 'fail';
  readonly checks: readonly MissionGateCheck[];
  readonly diff: MissionDiffSummary;
  readonly treeSha: string;
}

const executeCommand: MissionCommandExecutor = ({ command, args, cwd, stdin, env }) => new Promise((resolveResult) => {
  const options = { cwd, env: withoutReceiptSigningKeys({ ...ambientEnv(), ...env }), timeout: 1_800_000, maxBuffer: 4 * 1024 * 1024 };
  const child = execFile(command, args, options, (error, stdout, stderr) => {
    const exitCode = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
    resolveResult({ exitCode, stdout, stderr: stderr || error?.message || '' });
  });
  child.stdin?.on('error', () => undefined);
  child.stdin?.end(stdin);
});

async function withMissionJob<T>(key: MissionJobKey, action: (context: {
  readonly run: PreparedMissionRun;
  readonly job: PreparedMissionJob;
  readonly directory: string;
  readonly cacheRoot: string;
}) => Promise<T>): Promise<T> {
  const root = await canonicalPath(resolve(key.cacheRoot));
  const run = await loadPreparedMissionRun(root, key.runId);
  const index = run.jobs.findIndex(({ jobId }) => jobId === key.jobId);
  const job = run.jobs[index];
  if (job === undefined) throw new Error(`Mission job not found: ${key.jobId}`);
  const directory = join(root, 'runs', run.runId, `job-${index + 1}`);
  await assertCacheDirectory(directory);
  const lock = await acquireLock(directory, 'job');
  try {
    return await action({ run, job, directory, cacheRoot: root });
  } finally {
    await releaseLock(lock);
  }
}

async function assertJobWorktree(run: PreparedMissionRun, job: PreparedMissionJob): Promise<void> {
  if (await realpath(job.worktreePath) !== job.worktreePath || normalize(await gitWorktreeRoot(job.worktreePath)) !== job.worktreePath) {
    throw new Error(`Mission worktree moved: ${job.worktreePath}`);
  }
  const [repoDirs, jobDirs] = await Promise.all([
    resolveLocalGitDirs(run.repoRoot),
    resolveLocalGitDirs(job.worktreePath),
  ]);
  if (repoDirs !== undefined && jobDirs !== undefined) {
    const headRaw = await readFile(join(jobDirs.gitDir, 'HEAD'), 'utf8').catch(() => '');
    const expectedHead = `ref: refs/heads/${job.branchName}`;
    if (repoDirs.commonDir !== jobDirs.commonDir || headRaw.replace(/\r?\n$/, '') !== expectedHead) {
      throw new Error(`Unexpected repository or branch for job ${job.jobId}`);
    }
    const currentHeadSha = await tryResolveLooseCommit(job.worktreePath, 'HEAD');
    if (currentHeadSha !== job.baseSha) {
      const fastAncestor = typeof currentHeadSha === 'string'
        ? await tryIsLooseCommitAncestor(job.worktreePath, job.baseSha, currentHeadSha)
        : undefined;
      if (fastAncestor !== true) {
        await execGit(job.worktreePath, ['merge-base', '--is-ancestor', job.baseSha, 'HEAD']);
      }
    }
    return;
  }
  const [repoGitDir, jobGitDir, branch] = await Promise.all([
    execGit(run.repoRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
    execGit(job.worktreePath, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
    execGit(job.worktreePath, ['symbolic-ref', '--quiet', 'HEAD']),
  ]);
  if (await realpath(repoGitDir.trimEnd()) !== await realpath(jobGitDir.trimEnd()) || branch.trimEnd() !== `refs/heads/${job.branchName}`) {
    throw new Error(`Unexpected repository or branch for job ${job.jobId}`);
  }
  await execGit(job.worktreePath, ['merge-base', '--is-ancestor', job.baseSha, 'HEAD']);
}

const execFileAsync = promisify(execFile);

function zeroDircV2StatCache(source: Buffer): Buffer | undefined {
  if (source.length < 32 || source.subarray(0, 4).toString('latin1') !== 'DIRC') return undefined;
  if (source.readUInt32BE(4) !== 2) return undefined;
  const trailerOffset = source.length - 20;
  if (!createHash('sha1').update(source.subarray(0, trailerOffset)).digest().equals(source.subarray(trailerOffset))) {
    return undefined;
  }
  const count = source.readUInt32BE(8);
  const copy = Buffer.from(source);
  let offset = 12;
  for (let i = 0; i < count; i++) {
    if (offset + 62 >= trailerOffset) return undefined;
    const flags = copy.readUInt16BE(offset + 60);
    if ((flags & 0x4000) !== 0) return undefined;
    const nulPos = copy.indexOf(0, offset + 62);
    if (nulPos < 0 || nulPos >= trailerOffset) return undefined;
    copy.fill(0, offset, offset + 16);
    offset += ((nulPos - offset) + 8) & ~7;
  }
  const entriesEnd = offset;
  let extOffset = entriesEnd;
  while (extOffset < trailerOffset) {
    if (extOffset + 8 > trailerOffset) return undefined;
    const firstByte = copy[extOffset];
    if (firstByte === undefined || firstByte < 0x41 || firstByte > 0x5a) return undefined;
    const extSize = copy.readUInt32BE(extOffset + 4);
    extOffset += 8 + extSize;
  }
  if (extOffset !== trailerOffset) return undefined;
  const out = Buffer.allocUnsafe(entriesEnd + 20);
  copy.copy(out, 0, 0, entriesEnd);
  createHash('sha1').update(out.subarray(0, entriesEnd)).digest().copy(out, entriesEnd);
  return out;
}

async function withMissionSnapshot<T>(worktreePath: string, directory: string, use: (treeSha: string, index: string) => T | Promise<T>): Promise<T> {
  await ensureDir(directory);
  const scratch = await mkdtemp(join(directory, 'index-'));
  try {
    const index = join(scratch, 'index');
    const fastTree = await tryWriteSnapshotTreeAndIndexInProcess(worktreePath, index);
    if (fastTree !== undefined) return await use(fastTree, index);
    const env = withoutReceiptSigningKeys({ ...ambientEnv(), GIT_INDEX_FILE: index });
    const git = async (...args: string[]) => (await execFileAsync('git', args, { cwd: worktreePath, env })).stdout.trim();
    const localDirs = await resolveLocalGitDirs(worktreePath);
    const realIndex = localDirs !== undefined
      ? join(localDirs.gitDir, 'index')
      : (await execGit(worktreePath, ['rev-parse', '--path-format=absolute', '--git-path', 'index'])).trimEnd();
    const rawIndex = await readFile(realIndex).catch(() => undefined);
    const zeroed = rawIndex === undefined ? undefined : zeroDircV2StatCache(rawIndex);
    if (zeroed !== undefined) {
      await writeFile(index, zeroed);
    } else {
      await copyFile(realIndex, index);
      const stagedTree = await git('write-tree');
      await rm(index);
      await git('read-tree', stagedTree);
    }
    await git('add', '--all', '--');
    return await use(await git('write-tree'), index);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function snapshotTreeSha(worktreePath: string, directory: string): Promise<string> {
  const fast = await tryWriteSnapshotTreeInProcess(worktreePath);
  if (fast !== undefined) return fast;
  return withMissionSnapshot(worktreePath, directory, (treeSha) => treeSha);
}

function missionTreeSha(worktreePath: string, directory: string): Promise<string> {
  return snapshotTreeSha(worktreePath, directory);
}

async function isUnchangedFromBaseTree(worktreePath: string, baseSha: string, targetSha: string): Promise<boolean> {
  if (targetSha === baseSha) return true;
  const baseTree = await tryReadLooseCommitTree(worktreePath, baseSha);
  if (baseTree === undefined) return false;
  if (targetSha === baseTree) return true;
  return await tryReadLooseCommitTree(worktreePath, targetSha) === baseTree;
}

async function missionDiff(job: PreparedMissionJob, treeSha: string): Promise<MissionDiffSummary> {
  if (await isUnchangedFromBaseTree(job.worktreePath, job.baseSha, treeSha)) {
    return { baseSha: job.baseSha, changedFiles: [], addedLines: 0 };
  }
  const fast = await tryDiffLooseTreeNumstat(job.worktreePath, job.baseSha, treeSha);
  if (fast !== undefined) {
    return { baseSha: job.baseSha, changedFiles: [...fast.changedFiles], addedLines: fast.addedLines };
  }
  const output = await execGit(job.worktreePath, [
    'diff', '--numstat', '-z', '--no-ext-diff', '--no-textconv', '--no-renames', job.baseSha, treeSha, '--',
  ]);
  const changedFiles: string[] = [];
  let addedLines = 0;
  for (const row of output.split('\0').filter(Boolean)) {
    const [, added, file] = /^([\d-]+)\t[\d-]+\t([\s\S]+)$/.exec(row) ?? [];
    if (added === undefined || file === undefined) throw new Error('Invalid Git diff statistics');
    changedFiles.push(file);
    addedLines += added === '-' ? 0 : Number(added);
  }
  return { baseSha: job.baseSha, changedFiles: changedFiles.sort(), addedLines };
}

async function missionChangedLineCount(job: PreparedMissionJob, treeSha: string): Promise<number> {
  if (await isUnchangedFromBaseTree(job.worktreePath, job.baseSha, treeSha)) return 0;
  const fast = await tryDiffLooseTreeNumstat(job.worktreePath, job.baseSha, treeSha);
  if (fast !== undefined) return fast.addedLines + fast.deletedLines;
  const output = await execGit(job.worktreePath, [
    'diff', '--numstat', '-z', '--no-ext-diff', '--no-textconv', '--no-renames', job.baseSha, treeSha, '--',
  ]);
  return output.split('\0').filter(Boolean).reduce((total, row) => {
    const [added, deleted] = row.split('\t', 2).map((count) => count === '-' ? 0 : Number(count));
    return total + (added ?? 0) + (deleted ?? 0);
  }, 0);
}

async function runGateCommand(
  executor: MissionCommandExecutor, id: string, command: HarnessCommandSpec, env?: NodeJS.ProcessEnv,
): Promise<MissionGateCheck> {
  try {
    const result = await executor(env === undefined ? command : { ...command, env });
    return { id, status: result.exitCode === 0 ? 'pass' : 'fail', command, ...result };
  } catch (error) {
    return { id, status: 'fail', command, summary: errorMessage(error) };
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function runTrustedGateCommand(options: MissionGateOptions, trustStatus: TrustStatus | undefined, cwd: string, id: string, command: string): Promise<MissionGateCheck> {
  if (trustStatus !== 'trusted') {
    return Promise.resolve({ id, status: 'blocked', summary: 'Repository trust approval is required for this command.' });
  }
  const shellCommand = process.platform === 'win32'
    ? { command: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', command], cwd }
    : { command: 'sh', args: ['-c', command], cwd };
  return runGateCommand(options.executor ?? executeCommand, id, shellCommand);
}

const TEST_COUNT_KEYS = ['total', 'passed', 'failed', 'skipped', 'cancelled'] as const;
const STRUCTURED_TEST_KEYS = ['mode', 'status', 'execution', 'tool', 'durationMs', 'command'] as const;

function isTestCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isTestDuration(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function hasExecutionCounts(value: unknown, status: TestExecutionStatus): value is TestExecutionEvidence {
  if (!isRecord(value) || value.status !== status) return false;
  return TEST_COUNT_KEYS.every((key) => isTestCount(value[key]));
}

function isCompleteStructuredTestResult(
  value: unknown, expectedMode: string, executionStatus: TestExecutionStatus = 'success',
): value is Record<string, unknown> & Pick<TestRunResult, 'stdout' | 'stderr' | 'execution'> {
  if (!isRecord(value) || value.mode !== expectedMode || value.status !== 'pass'
    || (value.tool !== 'jest' && value.tool !== 'vitest' && value.tool !== 'node-test' && value.tool !== 'generic-test')
    || !isTestDuration(value.durationMs)
    || typeof value.command !== 'string' || value.command.trim() === ''
    || value.exitCode !== 0
    || typeof value.stdout !== 'string' || typeof value.stderr !== 'string') return false;
  return hasExecutionCounts(value.execution, executionStatus);
}

function isProvenSkippedResult(record: unknown, expectedMode: string, reading: MissionTestReading, cwd: string): boolean {
  if (reading.kind !== 'rejected' || reading.reason !== 'not-proven'
    || !isCompleteStructuredTestResult(record, expectedMode, 'skipped')) return false;
  const { stdout, stderr, execution: claimed } = record;
  const parsed = classifyTestExecution({ stdout, stderr, exitCode: 0, workspace: { cwd, root: cwd } });
  return parsed.status === 'skipped' && parsed.format === claimed?.format
    && TEST_COUNT_KEYS.every((key) => parsed[key] === claimed?.[key]);
}

function testFailureReason(reading: MissionTestReading): string {
  if (reading.kind === 'failed') return reading.reason;
  if (reading.kind === 'rejected') return reading.reason;
  return reading.execution.status;
}

function testGateCheck(
  command: Extract<MissionGateCommand, { readonly kind: 'test' }>,
  invocation: HarnessCommandSpec,
  cwd: string,
  result: Pick<TestRunResult, 'exitCode' | 'stdout' | 'stderr'> | TestRunResult,
): MissionGateCheck {
  const record: Record<string, unknown> = isRecord(result) ? result : {};
  const structured = STRUCTURED_TEST_KEYS.some((key) => Object.hasOwn(record, key));
  const output = structured
    ? JSON.stringify({
      mode: record.mode,
      status: record.status,
      execution: record.execution,
      exitCode: record.exitCode,
      stdout: record.stdout,
      stderr: record.stderr,
    })
    : result.stdout;
  const outputStderr = structured ? '' : result.stderr;
  const reading = readMissionTestReport({
    stdout: output,
    stderr: outputStderr,
    exitCode: result.exitCode,
    expectedMode: command.mode,
    workspace: { cwd, root: cwd },
  });
  const successful = reading.kind === 'raw' || reading.kind === 'report'
    ? reading.execution.status === 'success'
    : false;
  const validStructured = !structured || isCompleteStructuredTestResult(record, command.mode);
  const passed = result.exitCode === 0 && successful && validStructured;
  const failureSummary = (): string => {
    if (isProvenSkippedResult(record, command.mode, reading, cwd)) return 'Test execution evidence was not proven (skipped).';
    return validStructured
      ? `Test execution evidence was not proven (${testFailureReason(reading)}).`
      : 'Test execution metadata was incomplete or invalid.';
  };
  return {
    id: 'test', status: passed ? 'pass' : 'fail', command: invocation,
    exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr,
    ...(passed || result.exitCode !== 0 ? {} : { summary: failureSummary() }),
  };
}

async function runPreparedCheck(
  options: MissionGateOptions, job: PreparedMissionJob, command: Exclude<MissionGateCommand, PlannedWorkflow>, index: string,
): Promise<MissionGateCheck> {
  const { jobId, baseSha, worktreePath: cwd } = job;
  if (command.kind === 'check' && options.gateVerifier) {
    try {
      const { passed, summary, checks } = await options.gateVerifier({ jobId, baseSha, worktreePath: cwd });
      return {
        id: 'check', status: passed ? 'pass' : 'fail',
        ...(summary === undefined ? {} : { summary }), ...(checks === undefined ? {} : { results: checks }),
      };
    } catch (error) {
      return { id: 'check', status: 'fail', summary: errorMessage(error) };
    }
  }
  const args = command.kind === 'check' ? ['check', '--base', baseSha] : ['test', '--mode', command.mode];
  const invocation = { command: options.svegaBin ?? 'svega', args: [...(options.svegaArgs ?? []), ...args], cwd };
  if (command.kind === 'test') {
    if (options.runTestMode !== undefined) {
      try {
        const result = await options.runTestMode(cwd, command.mode, command.requireConfigured);
        if (result !== undefined) {
          return testGateCheck(command, invocation, cwd, result);
        }
        if (command.requireConfigured) {
          return { id: 'test', status: 'fail', summary: `No test command for mode "${command.mode}" in the job policy.` };
        }
      } catch (error) {
        return { id: 'test', status: 'fail', command: invocation, summary: errorMessage(error) };
      }
    }
    try {
      const result = await (options.executor ?? executeCommand)(invocation);
      return testGateCheck(command, invocation, cwd, result);
    } catch (error) {
      return { id: 'test', status: 'fail', command: invocation, summary: errorMessage(error) };
    }
  }
  return runGateCommand(options.executor ?? executeCommand, command.kind, invocation,
    { GIT_INDEX_FILE: index });
}

export async function runMissionGate(options: MissionGateOptions): Promise<MissionGateOutcome> {
  return withMissionJob(options, async ({ run, job, directory }) => {
    if (await readJsonIfExists(join(directory, 'finalization.json')) !== undefined) {
      throw new Error('Mission job finalization already started');
    }
    const path = join(directory, 'gate.json');
    await rm(path, { force: true });
    await assertApprovedPredecessors(run, job, directory);
    await assertJobWorktree(run, job);
    const needsIndexFile = options.gateVerifier === undefined
      && job.gateCommands.some((command) => command.kind === 'check');
    const runChecksWithTree = async (initialTree: string, index: string) => {
      const checks: MissionGateCheck[] = [];
      const workflows = new Map<string, PlannedWorkflow>();
      for (const workflow of requiredWorkflows(run.repoRoot, options.postCheckWorkflows ?? [])) {
        workflows.set(`${workflow.stage}:${workflow.id}`, workflow);
      }
      for (const command of job.gateCommands) {
        if (command.kind === 'workflow') workflows.set(`${command.stage}:${command.id}`, command);
        else checks.push(await runPreparedCheck(options, job, command, index));
      }
      const trustStatus = workflows.size > 0 && options.authorizeWorkflows !== undefined
        ? await options.authorizeWorkflows(job, [...workflows.values()]) : options.trustStatus;
      for (const stage of ['post-build', 'pre-pr']) {
        for (const [id, workflow] of workflows) {
          if (workflow.stage === stage) checks.push(await runTrustedGateCommand(options, trustStatus, job.worktreePath, id, workflow.command));
        }
      }
      return { checks, initialTree };
    };
    const fastInitialTree = needsIndexFile ? undefined : await tryWriteSnapshotTreeInProcess(job.worktreePath);
    const { checks, initialTree } = fastInitialTree !== undefined
      ? await runChecksWithTree(fastInitialTree, '')
      : await withMissionSnapshot(job.worktreePath, directory, runChecksWithTree);
    await assertJobWorktree(run, job);
    const treeSha = await missionTreeSha(job.worktreePath, directory);
    if (treeSha !== initialTree) checks.push({ id: 'worktree-integrity', status: 'fail', summary: 'The worktree changed during the gate.' });
    const diff = await missionDiff(job, treeSha);
    const primaryCheck = checks[0];
    if (!job.gateCommands.some((command) => command.kind === 'test')
      && primaryCheck?.id === 'check' && primaryCheck.status === 'pass'
      && !hasExercisingCheck(primaryCheck.results ?? [], isDocumentationOnly(diff.changedFiles))) {
      checks[0] = {
        ...primaryCheck,
        status: 'fail',
        summary: 'A successful mission check requires a passing exercise check, or a valid static check for documentation-only changes.',
      };
    }
    const outcome: MissionGateOutcome = {
      runId: run.runId, jobId: job.jobId, status: checks.every(({ status }) => status === 'pass') ? 'pass' : 'fail', checks, diff, treeSha,
    };
    await writeJsonAtomic(path, outcome);
    return outcome;
  });
}

export type MissionVerdict = 'approve' | 'reject' | 'escalate';

interface MissionCommitRequest extends PreparedMissionJob {
  readonly repoRoot: string;
  readonly message: string;
}

interface DraftPrRequest extends MissionCommitRequest {
  readonly summary: string;
  readonly commitSha: string;
}

export interface FinalizeMissionJobOptions extends MissionJobKey {
  readonly verdict: MissionVerdict;
  readonly summary: string;
  readonly ownerId?: string;
  readonly verifierId?: string;
  readonly blockingReasons?: readonly string[];
  readonly openDraftPr?: boolean;
  readonly committer?: (request: MissionCommitRequest) => Promise<unknown>;
  readonly prOpener?: (request: DraftPrRequest) => Promise<string>;
  readonly onTrailEvent?: (entry: TrailEntry) => void | Promise<void>;
}

export interface MissionJobOutcome {
  readonly runId: string;
  readonly jobId: string;
  readonly verdict: MissionVerdict;
  readonly summary: string;
  readonly blockingReasons: readonly string[];
  readonly branchName: string;
  readonly branchRetained: boolean;
  readonly baseSha: string;
  readonly headSha?: string;
  readonly gateSummary: string;
  readonly commitSha?: string;
  readonly prUrl?: string;
}

type StoredMissionOutcome = Omit<MissionJobOutcome, 'baseSha' | 'gateSummary'>
  & Partial<Pick<MissionJobOutcome, 'baseSha' | 'gateSummary'>>;

interface FinalizationState<Outcome = MissionJobOutcome> {
  readonly phase: 'committed' | 'pr-handled' | 'complete';
  readonly outcome: Outcome;
  readonly openDraftPr: boolean;
  readonly timestamp: string;
  readonly files?: readonly string[];
}

function isVerdict(value: unknown): value is MissionVerdict {
  return value === 'approve' || value === 'reject' || value === 'escalate';
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === 'string');
}

function isFinalizationState(value: unknown): value is FinalizationState<StoredMissionOutcome> {
  if (!isRecord(value) || !isRecord(value.outcome)) return false;
  const { outcome, phase, openDraftPr, timestamp, files } = value;
  return (phase === 'committed' || phase === 'pr-handled' || phase === 'complete')
    && typeof openDraftPr === 'boolean' && typeof timestamp === 'string' && Number.isFinite(Date.parse(timestamp))
    && (files === undefined || (isStringArray(files) && files.every(Boolean)))
    && typeof outcome.runId === 'string' && typeof outcome.jobId === 'string' && typeof outcome.branchName === 'string'
    && isVerdict(outcome.verdict) && typeof outcome.summary === 'string' && isStringArray(outcome.blockingReasons)
    && typeof outcome.branchRetained === 'boolean' && (outcome.commitSha === undefined || typeof outcome.commitSha === 'string')
    && (outcome.baseSha === undefined || typeof outcome.baseSha === 'string')
    && (outcome.headSha === undefined || typeof outcome.headSha === 'string')
    && (outcome.gateSummary === undefined || typeof outcome.gateSummary === 'string')
    && (outcome.prUrl === undefined || typeof outcome.prUrl === 'string');
}

async function assertApprovedPredecessors(run: PreparedMissionRun, job: PreparedMissionJob, directory: string): Promise<void> {
  for (const id of job.dependsOn ?? []) {
    const index = run.jobs.findIndex(({ jobId }) => jobId === id);
    const predecessorDirectory = join(dirname(directory), `job-${index + 1}`);
    const state = await readJsonIfExists(join(predecessorDirectory, 'finalization.json')).catch(() => undefined);
    if (await canonicalPath(predecessorDirectory) !== predecessorDirectory || !isApprovedFinalization(state, run.runId, run.jobs[index])) {
      throw new Error(`Mission job ${job.jobId} requires an approved finalization of ${id}`);
    }
  }
}

function isApprovedFinalization(state: unknown, runId: string, job: PreparedMissionJob | undefined): boolean {
  if (job === undefined || !isFinalizationState(state) || state.phase !== 'complete') return false;
  const { outcome } = state;
  return outcome.verdict === 'approve' && outcome.blockingReasons.length === 0
    && outcome.runId === runId && outcome.jobId === job.jobId && outcome.branchName === job.branchName
    && outcome.baseSha === job.baseSha && outcome.headSha === outcome.commitSha
    && outcome.commitSha !== undefined && /^(?:[a-f\d]{40}|[a-f\d]{64})$/.test(outcome.commitSha);
}

function summarizeGateChecks(gate: unknown): string {
  if (!isRecord(gate) || !Array.isArray(gate.checks)) return '';
  const checks: readonly unknown[] = gate.checks;
  const passed: string[] = [];
  for (const check of checks) {
    if (!isRecord(check) || check.status !== 'pass' || typeof check.id !== 'string') continue;
    const summary = typeof check.summary === 'string' ? check.summary.trim() : '';
    passed.push(summary ? `${check.id}: ${summary}` : `${check.id}: passed`);
  }
  return passed.join('\n');
}

async function commitApprovedJob(
  options: FinalizeMissionJobOptions, request: MissionCommitRequest, directory: string, gate: unknown,
): Promise<string> {
  if (!isRecord(gate) || gate.status !== 'pass' || gate.jobId !== options.jobId || gate.runId !== options.runId
    || typeof gate.treeSha !== 'string') throw new Error('A passing mission gate is required before approval');
  const { worktreePath, message } = request;
  if (await missionTreeSha(worktreePath, directory) !== gate.treeSha) throw new Error('The worktree changed since the gate');
  const fastBeforeHead = await tryResolveLooseCommit(worktreePath, 'HEAD');
  const fastBeforeTree = typeof fastBeforeHead === 'string' ? await tryReadLooseCommitTree(worktreePath, fastBeforeHead) : undefined;
  if (options.committer === undefined && fastBeforeTree !== undefined && fastBeforeTree === gate.treeSha
    && typeof fastBeforeHead === 'string' && await tryIsWorktreeCleanAtHead(worktreePath) === true) {
    return fastBeforeHead;
  }
  if (options.committer === undefined && fastBeforeTree !== undefined && fastBeforeTree !== gate.treeSha) {
    const fastCommitted = tryCommitAllLooseSync(worktreePath, { message, expectedTreeSha: gate.treeSha });
    if (fastCommitted !== undefined) {
      if (await missionTreeSha(worktreePath, directory) !== gate.treeSha) throw new Error('The commit does not match the gated worktree');
      return fastCommitted;
    }
  }
  await execGit(worktreePath, ['read-tree', gate.treeSha]);
  const beforeTree = fastBeforeTree
    ?? (await execGit(worktreePath, ['rev-parse', 'HEAD^{tree}'])).trim();
  if (beforeTree !== gate.treeSha) {
    if (options.committer) await options.committer(request);
    else await execGit(worktreePath, ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', 'commit', '-m', message]);
  }
  const fastAfterHead = await tryResolveLooseCommit(worktreePath, 'HEAD');
  const afterHead = typeof fastAfterHead === 'string'
    ? fastAfterHead
    : (await execGit(worktreePath, ['rev-parse', 'HEAD'])).trim();
  const afterTree = (await tryReadLooseCommitTree(worktreePath, afterHead))
    ?? (await execGit(worktreePath, ['rev-parse', 'HEAD^{tree}'])).trim();
  if (afterTree !== gate.treeSha
    || await missionTreeSha(worktreePath, directory) !== gate.treeSha) throw new Error('The commit does not match the gated worktree');
  return afterHead;
}

async function openDraftPullRequest(request: DraftPrRequest): Promise<string> {
  const { branchName, worktreePath: cwd, summary, message, commitSha } = request;
  const existing = await executeCommand({ command: 'gh', args: ['pr', 'view', branchName, '--json', 'url,isDraft'], cwd });
  if (existing.exitCode === 0) {
    const result: unknown = JSON.parse(existing.stdout);
    if (isRecord(result) && result.isDraft === true && typeof result.url === 'string') return result.url;
    throw new Error(`Branch ${branchName} already has a pull request`);
  }
  await execGit(cwd, ['-c', 'core.hooksPath=/dev/null', 'push', 'origin', `${commitSha}:refs/heads/${branchName}`]);
  const result = await executeCommand({
    command: 'gh', args: ['pr', 'create', '--draft', '--head', branchName, '--title', message, '--body', summary], cwd,
  });
  if (result.exitCode !== 0) throw new Error(result.stderr || 'Draft pull request creation failed');
  return result.stdout.trim();
}

async function removeFinalizedWorktree(run: PreparedMissionRun, job: PreparedMissionJob, retained: boolean): Promise<void> {
  if (job.worktreeOwnership === 'external') return;
  if ((await registeredWorktreePaths(run.repoRoot)).includes(job.worktreePath)) {
    if (await canonicalPath(job.worktreePath) !== job.worktreePath) throw new Error(`Mission worktree moved: ${job.worktreePath}`);
    const fastRemoved = await tryRemoveLinkedWorktreeInProcess(run.repoRoot, job.worktreePath, {
      force: true,
      ...(!retained ? { forceDeleteBranch: job.branchName } : {}),
    });
    if (fastRemoved) return;
    await execGit(run.repoRoot, ['worktree', 'remove', '--force', '--', job.worktreePath]);
  }
  if (!retained) {
    if (await branchExists(run.repoRoot, job.branchName)) await execGit(run.repoRoot, ['branch', '-D', '--', job.branchName]);
  }
}

export async function finalizeMissionJob(options: FinalizeMissionJobOptions): Promise<MissionJobOutcome> {
  if (!isVerdict(options.verdict) || !options.summary.trim()) throw new Error('Finalization requires a verdict and summary');
  const { ownerId, verifierId } = options;
  if (options.verdict === 'approve' && ownerId !== undefined && verifierId !== undefined && ownerId.trim() === verifierId.trim()) {
    throw new Error('Mission approval requires an independent verifier distinct from the builder');
  }
  const blockingReasons = options.blockingReasons ?? [];
  if (options.verdict === 'approve' && blockingReasons.length) throw new Error('Approved jobs cannot have blocking reasons');
  return withMissionJob(options, async ({ run, job, directory, cacheRoot }) => {
    const path = join(directory, 'finalization.json');
    const outcomePath = join(directory, 'finalize.json');
    const gatePath = join(directory, 'gate.json');
    const previous = await readJsonIfExists(path);
    if (previous !== undefined && (!isFinalizationState(previous) || previous.outcome.runId !== run.runId
      || previous.outcome.jobId !== job.jobId || previous.outcome.branchName !== job.branchName)) {
      throw new Error(`Invalid mission finalization record: ${path}`);
    }
    if (previous !== undefined && previous.outcome.verdict !== options.verdict) throw new Error('Mission finalization already started with a different verdict');
    if (options.verdict === 'approve' && previous?.phase !== 'complete') await assertApprovedPredecessors(run, job, directory);
    const { runId, repoRoot } = run;
    const { jobId, branchName, baseSha } = job;
    const request = { ...job, repoRoot, message: `Complete mission job ${jobId}` };
    let state: FinalizationState;
    if (previous !== undefined) {
      const { outcome } = previous;
      const gateSummary = outcome.gateSummary ?? summarizeGateChecks(await readJsonIfExists(gatePath).catch(() => undefined));
      state = { ...previous, outcome: { ...outcome, baseSha, gateSummary,
        ...(outcome.commitSha === undefined ? {} : { headSha: outcome.commitSha }) } };
      if (state.phase === 'complete') {
        if (outcome.baseSha === undefined) {
          await writeJsonAtomic(outcomePath, state.outcome);
          await writeJsonAtomic(path, state);
        }
        return state.outcome;
      }
    } else {
      await assertJobWorktree(run, job);
      const approved = options.verdict === 'approve';
      const gate = approved ? await readJsonIfExists(gatePath) : await readJsonIfExists(gatePath).catch(() => undefined);
      const commitSha = approved ? await commitApprovedJob(options, request, directory, gate) : undefined;
      const diff = commitSha === undefined
        ? await missionTreeSha(job.worktreePath, directory).then((tree) => missionDiff(job, tree)).catch(() => undefined)
        : await missionDiff(job, commitSha);
      const files = diff?.changedFiles;
      state = {
        phase: 'committed', timestamp: new Date().toISOString(),
        openDraftPr: options.openDraftPr === true && approved && Boolean(files?.length),
        ...(files === undefined ? {} : { files }),
        outcome: {
          runId, jobId, branchName, baseSha, verdict: options.verdict, summary: options.summary, blockingReasons,
          gateSummary: summarizeGateChecks(gate),
          branchRetained: job.worktreeOwnership === 'external' || run.keepBranches === 'all' || (approved && run.keepBranches === 'verified-only'),
          ...(commitSha === undefined ? {} : { commitSha, headSha: commitSha }),
        },
      };
      await writeJsonAtomic(path, state);
    }
    if (state.phase === 'committed') {
      const { commitSha, summary } = state.outcome;
      const prUrl = state.openDraftPr && commitSha !== undefined
        ? await (options.prOpener ?? openDraftPullRequest)({ ...request, commitSha, summary }) : undefined;
      if (state.openDraftPr && !prUrl?.trim()) throw new Error('Draft PR opener did not return a URL');
      state = { ...state, phase: 'pr-handled', outcome: { ...state.outcome, ...(prUrl === undefined ? {} : { prUrl }) } };
      await writeJsonAtomic(path, state);
    }
    const { outcome, timestamp, files } = state;
    await withRepositoryWorktrees(cacheRoot, repoRoot, () => removeFinalizedWorktree(run, job, outcome.branchRetained));
    const trailDirectory = join(dirname(directory), 'outcomes');
    await assertCacheDirectory(trailDirectory);
    const entry: TrailEntry = {
      timestamp, jobId, runId, targetId: job.verifierTarget.id, status: outcome.verdict === 'approve' ? 'succeeded' : 'failed',
      ...(files === undefined ? {} : { files }),
      summary: [outcome.summary, ...outcome.blockingReasons].join('\n'),
    };
    const recorded = (await readOutcomeTrail(trailDirectory)).some((item) => item.jobId === jobId && item.timestamp === timestamp);
    if (!recorded) await appendOutcomeTrail(trailDirectory, entry);
    await writeJsonAtomic(outcomePath, outcome);
    await writeJsonAtomic(path, { ...state, phase: 'complete' });
    if (!recorded) await options.onTrailEvent?.(entry);
    return outcome;
  });
}

export interface MissionScopeBudget {
  readonly allowedPaths?: readonly string[];
  readonly forbiddenPaths?: readonly string[];
  readonly maxDiffLines?: number;
  readonly jobAllowedPaths?: Readonly<Record<string, readonly string[]>>;
}

export interface RunMissionOptions extends Omit<PrepareMissionOptions, 'executionMode'>,
  Omit<MissionGateOptions, keyof MissionJobKey>, Omit<FinalizeMissionJobOptions, keyof MissionJobKey | 'verdict' | 'summary' | 'blockingReasons'> {
  readonly executionMode?: 'headless';
  readonly maxFixRounds?: number;
  readonly parallel?: number;
  readonly jobPaths?: Readonly<Record<string, readonly string[]>>;
  readonly jobDependencies?: Readonly<Record<string, readonly string[]>>;
  readonly jobFeatures?: Readonly<Record<string, readonly string[]>>;
  readonly jobResources?: Readonly<Record<string, readonly string[]>>;
  readonly scopeBudget?: MissionScopeBudget;
}

export interface MissionAttempt {
  readonly round: number;
  readonly builderTargetId: string;
  readonly stage: 'builder' | 'gate' | 'verifier';
  readonly approved: boolean;
  readonly summary: string;
  readonly blockingReasons: readonly string[];
  readonly gate?: MissionGateOutcome;
}

export type HeadlessMissionJobOutcome = MissionJobOutcome & { readonly attempts: readonly MissionAttempt[] } & (
  | { readonly finalized: true }
  | { readonly finalized: false; readonly error: string }
);

export interface MissionReport {
  readonly runId: string;
  readonly repoRoot: string;
  readonly status: 'pass' | 'fail';
  readonly jobs: readonly HeadlessMissionJobOutcome[];
}

async function ownsUnicodeAlias(job: PreparedMissionJob, treeSha: string, file: string, owned: string): Promise<boolean> {
  const directoryOnly = owned.endsWith('/');
  const spelled = directoryOnly ? owned.slice(0, -1) : owned;
  const depth = spelled.split('/').length;
  const segments = file.split('/');
  const prefix = segments.slice(0, depth).join('/');
  if (process.platform !== 'darwin' || (directoryOnly && segments.length === depth)
    || prefix === spelled || prefix.normalize('NFC') !== spelled.normalize('NFC')) return false;
  const cwd = job.worktreePath;
  try {
    if ((await execGit(cwd, ['config', '--type=bool', '--get', 'core.precomposeunicode'])).trim() !== 'true') return false;
    const [reported, declaredPath] = await Promise.all([realpath(join(cwd, prefix)), realpath(join(cwd, spelled))]);
    if (reported !== declaredPath || reported.normalize('NFC') !== join(cwd, prefix).normalize('NFC')) return false;
    const trees = await Promise.all([job.baseSha, treeSha].map((tree) => execGit(cwd, ['ls-tree', '-r', '-z', '--name-only', tree])));
    return !trees.join('').split('\0').some((name) => {
      const parts = name.split('/');
      return segments.slice(0, depth).some((_, index) => {
        const tracked = parts.slice(0, index + 1).join('/');
        const expected = segments.slice(0, index + 1).join('/');
        return tracked !== expected && tracked.normalize('NFC') === expected.normalize('NFC');
      });
    });
  } catch {
    return false;
  }
}

async function outsideOwnedPaths(
  job: PreparedMissionJob, treeSha: string, changedFiles: readonly string[], owned: readonly string[] | undefined,
): Promise<string[]> {
  if (owned === undefined) return [];
  const outside: string[] = [];
  for (const file of changedFiles) {
    if (owned.some((path) => file === path || file.startsWith(path.endsWith('/') ? path : `${path}/`))) continue;
    const aliased = await Promise.all(owned.map((path) => ownsUnicodeAlias(job, treeSha, file, path)));
    if (!aliased.includes(true)) outside.push(`${file}: not-allowed`);
  }
  return outside;
}

function parseReview(stdout: string): Pick<MissionAttempt, 'approved' | 'summary' | 'blockingReasons'> {
  const text = stdout.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
  let value: unknown;
  try {
    value = JSON.parse(fenced?.[1] ?? text);
  } catch (cause) {
    throw new Error('Verifier did not return a JSON verdict', { cause });
  }
  if (!isRecord(value) || (value.verdict !== 'approve' && value.verdict !== 'reject')
    || typeof value.summary !== 'string' || !value.summary.trim()
    || (value.blockingReasons !== undefined && !isStringArray(value.blockingReasons))) {
    throw new Error('Verifier returned an invalid verdict');
  }
  const blockingReasons = value.blockingReasons ?? [];
  return { approved: value.verdict === 'approve' && blockingReasons.length === 0, summary: value.summary, blockingReasons };
}

async function runMissionAttempt(
  options: RunMissionOptions, key: MissionJobKey, job: PreparedMissionJob, target: AgentTarget, round: number, feedback: string,
): Promise<MissionAttempt> {
  const executor = options.executor ?? executeCommand;
  const builderTargetId = target.id;
  let stage: MissionAttempt['stage'] = 'builder';
  let gate: MissionGateOutcome | undefined;
  try {
    const builderPrompt = feedback ? `${job.builderPrompt}\n\nFix the previous round's blocking issues:\n${feedback}` : job.builderPrompt;
    const build = await executor(buildHarnessCommand(target, builderPrompt, job.worktreePath));
    if (build.exitCode !== 0) throw new Error(`Builder exited ${build.exitCode}: ${(build.stderr || build.stdout).slice(-2000)}`);
    stage = 'gate';
    gate = await runMissionGate({ ...options, ...key });
    if (gate.status === 'fail') {
      const failed = gate.checks.filter(({ status }) => status !== 'pass');
      const failures = failed.map(({ id, exitCode, summary, stderr, stdout }) =>
        `${id}: ${summary || stderr?.slice(-2000) || stdout?.slice(-2000) || `exit ${exitCode ?? 'unknown'}`}`);
      const fixes = formatAgentFixFeedback({ status: 'fail', checks: failed.flatMap(({ results }) => results ?? []) });
      const blockingReasons = fixes.totalFindings > 0 ? [fixes.prompt, ...failures] : failures;
      return { round, builderTargetId, stage, approved: false, summary: 'Deterministic gate failed', blockingReasons, gate };
    }
    if (options.scopeBudget !== undefined) {
      const { changedFiles } = gate.diff;
      const changedLineCount = await missionChangedLineCount(job, gate.treeSha);
      const { allowedPaths, forbiddenPaths, maxDiffLines, jobAllowedPaths } = options.scopeBudget;
      const scope = evaluateTaskScope({
        ...(allowedPaths === undefined ? {} : { allowedPaths }),
        ...(forbiddenPaths === undefined ? {} : { forbiddenPaths }),
        ...(maxDiffLines === undefined ? {} : { maxDiffLines }),
        changedFiles,
        changedLineCount,
      });
      const outside = await outsideOwnedPaths(job, gate.treeSha, changedFiles, declared(jobAllowedPaths, job.jobId));
      const blockingReasons = [...outside, ...scope.reasons];
      if (blockingReasons.length > 0) {
        return { round, builderTargetId, stage, approved: false, summary: 'Mission scope budget exceeded', blockingReasons, gate };
      }
    }
    stage = 'verifier';
    const evidence = JSON.stringify({ diff: gate.diff, passedChecks: gate.checks.map(({ id }) => id) });
    const command = buildHarnessCommand(job.verifierTarget, `${job.verifierPrompt}\n\nMission gate evidence:\n${evidence}`, job.worktreePath);
    const reviewCommand = job.verifierTarget.harness === 'codex'
      ? { ...command, args: command.args.map((arg) => arg === 'workspace-write' ? 'read-only' : arg) } : command;
    const result = await executor(reviewCommand);
    if (result.exitCode !== 0) throw new Error(`Verifier exited ${result.exitCode}: ${result.stderr.slice(-2000)}`);
    const review = parseReview(result.stdout);
    const reviewedTree = gate.treeSha;
    await withMissionJob(key, async ({ run, directory }) => {
      await assertJobWorktree(run, job);
      if (await missionTreeSha(job.worktreePath, directory) !== reviewedTree) throw new Error('The worktree changed during independent review');
    });
    return { round, builderTargetId, stage, ...review, gate };
  } catch (error) {
    const summary = errorMessage(error);
    return { round, builderTargetId, stage, approved: false, summary, blockingReasons: [], ...(gate === undefined ? {} : { gate }) };
  }
}

async function runHeadlessJob(
  options: RunMissionOptions, job: PreparedMissionJob, key: MissionJobKey, maxFixRounds: number,
): Promise<HeadlessMissionJobOutcome> {
  const attempts: MissionAttempt[] = [];
  const escalation = options.routing.escalation;
  const alternate = options.routing.targets.find(({ id }) => id === escalation?.target
    && (!options.requireDistinctVerifier || id !== job.verifierTarget.id));
  let verdict: MissionVerdict = 'escalate';
  let summary = 'Mission fix rounds exhausted';
  let blockingReasons: readonly string[] = [];
  let feedback = '';
  for (let round = 0; round <= maxFixRounds; round++) {
    const target = escalation && alternate && round >= escalation.afterFailures ? alternate : job.builderTarget;
    const attempt = await runMissionAttempt(options, key, job, target, round + 1, feedback);
    attempts.push(attempt);
    if (attempt.approved) {
      verdict = 'approve';
      summary = attempt.summary;
      blockingReasons = [];
      break;
    }
    blockingReasons = [attempt.summary, ...attempt.blockingReasons];
    feedback = blockingReasons.join('\n');
  }
  return finalizeHeadlessJob(options, job, key, { verdict, summary, blockingReasons, attempts });
}

async function finalizeHeadlessJob(
  options: RunMissionOptions, job: PreparedMissionJob, key: MissionJobKey,
  result: { readonly verdict: MissionVerdict; readonly summary: string; readonly blockingReasons: readonly string[]; readonly attempts: readonly MissionAttempt[] },
): Promise<HeadlessMissionJobOutcome> {
  const { verdict, summary, blockingReasons, attempts } = result;
  try {
    const outcome = await finalizeMissionJob({ ...options, ...key, verdict, summary, blockingReasons });
    return { ...outcome, attempts, finalized: true };
  } catch (error) {
    const message = errorMessage(error);
    return {
      runId: key.runId, jobId: key.jobId, verdict: 'escalate', summary: 'Mission finalization failed',
      blockingReasons: [...blockingReasons, message], branchName: job.branchName, branchRetained: await branchExists(options.repoRoot, job.branchName),
      baseSha: job.baseSha, gateSummary: summarizeGateChecks(attempts.at(-1)?.gate),
      attempts, finalized: false, error: message,
    };
  }
}

async function branchExists(repoRoot: string, branchName: string): Promise<boolean> {
  const ref = `refs/heads/${branchName}`;
  return (await execGit(repoRoot, ['for-each-ref', '--format=%(refname)', ref])).split('\n').includes(ref);
}

const GRAPH_FIELDS = ['jobDependencies', 'jobFeatures', 'jobResources'] as const;
const SCHEDULE_FIELDS = ['jobPaths', ...GRAPH_FIELDS] as const;

function declared(record: Readonly<Record<string, readonly string[]>> | undefined, jobId: string): readonly string[] | undefined {
  return record !== undefined && Object.hasOwn(record, jobId) ? record[jobId] : undefined;
}

function validateMissionSchedule(options: RunMissionOptions): void {
  const ids = new Set(options.jobs.map(({ id }) => id));
  for (const field of SCHEDULE_FIELDS) {
    const record = options[field];
    if (record === undefined) continue;
    for (const [jobId, values] of Object.entries(record)) {
      if (!ids.has(jobId)) throw new Error(`${field} names unknown job: ${jobId}`);
      if (!isStringArray(values)) throw new Error(`${field} for ${jobId} must be an array of strings`);
    }
  }
  partitionTaskWaves(options.jobs.map(({ id }) => ({
    id,
    dependsOn: declared(options.jobDependencies, id) ?? [],
    features: declared(options.jobFeatures, id) ?? [],
    resources: declared(options.jobResources, id) ?? [],
  })));
}

export async function runMission(options: RunMissionOptions): Promise<MissionReport> {
  const { maxFixRounds = 1, parallel = 1, cacheRoot = resolveCacheRoot() } = options;
  if (!Number.isSafeInteger(maxFixRounds) || maxFixRounds < 0) throw new Error('Mission fix rounds must be a non-negative integer');
  if (!Number.isSafeInteger(parallel) || parallel < 1) throw new Error('Mission parallelism must be a positive integer');
  const { escalation, targets } = options.routing;
  if (escalation && (!Number.isSafeInteger(escalation.afterFailures) || escalation.afterFailures < 1
    || !targets.some(({ id }) => id === escalation.target))) throw new Error('Invalid mission escalation policy');
  const scheduled = SCHEDULE_FIELDS.some((field) => options[field] !== undefined);
  if (GRAPH_FIELDS.some((field) => options[field] !== undefined)) validateMissionSchedule(options);
  const run = await prepareMission({ ...options, cacheRoot, executionMode: 'headless' });
  const jobs: HeadlessMissionJobOutcome[] = [];
  const outcomes = new Map<string, HeadlessMissionJobOutcome>();
  const runJob = async (index: number, job: PreparedMissionJob) => {
    const key = { cacheRoot, runId: run.runId, jobId: job.jobId };
    const blocker = (declared(options.jobDependencies, job.jobId) ?? []).find((dependency) => outcomes.get(dependency)?.verdict !== 'approve');
    const outcome = blocker === undefined ? await runHeadlessJob(options, job, key, maxFixRounds)
      : await finalizeHeadlessJob(options, job, key, {
        verdict: 'escalate', summary: `Skipped: dependency ${blocker} did not pass`, blockingReasons: [`Dependency ${blocker} did not pass`], attempts: [],
      });
    jobs[index] = outcome;
    outcomes.set(job.jobId, outcome);
  };
  const runPool = async (entries: readonly (readonly [number, PreparedMissionJob])[]) => {
    const pending = entries.values();
    await Promise.all(Array.from({ length: Math.min(parallel, entries.length) }, async () => {
      for (const [index, job] of pending) await runJob(index, job);
    }));
  };
  if (!scheduled) {
    await runPool([...run.jobs.entries()]);
  } else {
    const waves = partitionTaskWaves(run.jobs.map((job, index) => {
      const paths = declared(options.jobPaths, job.jobId);
      return {
        id: job.jobId, index, job,
        ...(paths === undefined ? {} : { paths }),
        dependsOn: declared(options.jobDependencies, job.jobId) ?? [],
        features: declared(options.jobFeatures, job.jobId) ?? [],
        resources: declared(options.jobResources, job.jobId) ?? [],
      };
    }));
    for (const wave of waves) await runPool(wave.tasks.map(({ index, job }) => [index, job] as const));
  }
  return { runId: run.runId, repoRoot: run.repoRoot, status: jobs.every(({ verdict }) => verdict === 'approve') ? 'pass' : 'fail', jobs };
}

export function formatMissionReportText(report: MissionReport): string {
  return [`Mission ${report.runId} ${report.status}`, ...report.jobs.flatMap((job) => [
    `- ${job.jobId} ${job.verdict} (${job.attempts.length} rounds) — ${job.summary}`,
    ...job.blockingReasons.map((reason) => `  ${reason}`),
    ...(job.prUrl === undefined ? [] : [`  Draft PR ${job.prUrl}`]),
  ])].join('\n');
}
