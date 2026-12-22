import { type Dirent, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectHarnessStatuses } from '../adapters/harness-installer.js';
import { detectOrchestrators } from '../adapters/orchestrators.js';
import { probeQuintTool, type FormalTypedExecutor } from '../runners/formal.js';
import type {
  BootstrapProposal,
  BootstrapState,
  DoctorCheck,
  HarnessStatus,
  ModelRequirementSelector,
  PackLayer,
  PackRegistration,
  PolicyPackManifest,
  PstackMode,
  StackId,
  SvegaGlobalConfig,
  UpgradeAction,
  UpgradeFinding,
  UpgradePlan,
  UpgradeScope,
} from '../types.js';
import { prospectivePath, readJsonIfExists, resolveCachePaths } from './cache.js';
export { prospectivePath };
import { defaultSvegaConfigDir, loadSvegaConfig, resolvePstackConfig } from './config.js';
import { execGit, getGitWorktreeMutationEpoch, gitPrimaryRepoRoot, gitWorktreeRoot, readRemoteOriginUrlFast, resolveLocalGitDirs, tryListWorktreeFilesFast, tryResolveLooseCommit } from './git.js';
import { listStaleLocks } from './lock.js';
import { discoverModelCatalog } from './model-catalog.js';
import { ambientEnv } from './signing-env.js';
import {
  buildBootstrapManifest,
  isExclusiveRepoBinding,
  isValidBootstrapPackId,
  parseBootstrapState,
  scanRepository,
} from './pack-bootstrap.js';
import {
  compareSemver,
  CURRENT_PACK_SCHEMA_VERSION,
  diagnosePackUpgrade,
  isValidSemver,
  migratePackManifest,
} from './pack-migrate.js';
import {
  computeDirectorySha256,
  loadPackRegistry,
  parsePackSource,
  resolvePackSourceReadOnly,
} from './pack-sources.js';
import { assertMinVegaVersion, matchesPack, validatePolicyPack } from './policy-pack.js';
import {
  loadProjectScopeConfig,
  matchWorkspaceScope,
  parseRepoOverlayConfig,
  readRepoOverlayConfig,
  type RepoOverlayConfig,
  repoIdentity,
} from './project-config.js';
import { loadBaseline } from './ratchet.js';
import { auditRepoHygiene } from './repo-hygiene-audit.js';
import { SETUP_NEXT_STEP } from './readiness.js';
import { inspectRuntimeIdentity } from './runtime-identity.js';
import type { RuntimeIdentity } from './runtime-identity.js';
import { discoverSkillEcosystem, type SkillEcosystemReport } from './skill-ecosystem.js';
import { computeWorktreeId, detectStack } from './stack-detector.js';
import { auditTsconfigStrictness } from './tsconfig-audit.js';
import { computeConfigHash, evaluateRepoTrust, loadTrustStore } from './trust.js';
import {
  buildUpgradeReconciliation,
  type PreparedRuleSetChange,
  type PreparedUpgradeUnit,
  type UpgradePackSummary,
} from './upgrade.js';
import { diagnoseFeatureCoverage } from './doctor-coverage.js';
import type { FeatureCoverageFinding } from './doctor-coverage.js';
import type { FeaturePlanOptions } from './feature-plan.js';

export type { DoctorCheck };

export interface DoctorReport {
  readonly worktreeRoot: string;
  readonly status: DoctorCheck['status'];
  readonly checks: readonly DoctorCheck[];
  readonly runtime: RuntimeIdentity;
}

export interface DoctorOptions {
  readonly cwd?: string;
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly svegaRoot?: string;
  readonly svegaBin?: string;
  readonly pstackMode?: PstackMode;
  readonly currentVersion?: string;
  readonly formalTypedExecutor?: FormalTypedExecutor;
}

export interface InspectUpgradeOptions {
  readonly cwd?: string;
  readonly preResolvedWorktreeRoot?: string | undefined;
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly svegaRoot?: string;
  readonly svegaBin?: string;
  readonly currentVersion: string;
  readonly allPacks?: boolean;
  readonly skipHarnesses?: boolean;
  readonly skipBootstrap?: boolean;
}

export interface InspectedUpgradePack {
  readonly registration: PackRegistration;
  readonly kind: 'local-external' | 'in-repo' | 'remote';
  readonly localPath?: string;
  readonly isDirectory: boolean;
  readonly rawManifest?: unknown;
  readonly manifest?: PolicyPackManifest;
  readonly pinMismatchError?: string;
  readonly packReadError?: string;
  readonly bootstrapState?: BootstrapState;
  readonly bootstrapProposal?: BootstrapProposal;
  readonly preparedChange?: PreparedRuleSetChange;
  readonly findings: readonly UpgradeFinding[];
  readonly skipReason?: string;
}

export interface UpgradeInspectionState {
  readonly plan: UpgradePlan;
  readonly preparedUnits: readonly PreparedUpgradeUnit[];
  readonly skippedActions: readonly UpgradeAction[];
  readonly scope: UpgradeScope;
  readonly packs: readonly InspectedUpgradePack[];
  readonly harnesses: readonly HarnessStatus[];
  readonly config: SvegaGlobalConfig;
  readonly configSource: 'file' | 'default';
  readonly configPath: string;
  readonly inRepo: boolean;
  readonly worktreeRoot: string;
  readonly repoInfo?: { readonly org?: string; readonly name: string };
  readonly repoIdentity?: string;
  readonly pstackEnabled: boolean;
  readonly registryError?: string;
}

function safeFeatureCoverageLabel(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, (character) => {
    const code = character.codePointAt(0);
    return code === undefined ? '' : `\\u${code.toString(16).padStart(4, '0')}`;
  });
}

function formatFeatureCoverageFinding(finding: FeatureCoverageFinding): string {
  const feature = finding.featureId === undefined ? '' : ` (${safeFeatureCoverageLabel(finding.featureId)})`;
  return `${safeFeatureCoverageLabel(finding.path)}${feature} — ${finding.reason}`;
}

export function featureCoverageCheck(
  paths: readonly string[],
  options: FeaturePlanOptions,
): DoctorCheck | undefined {
  if (paths.length === 0) return undefined;
  const findings = diagnoseFeatureCoverage(paths, options);
  if (findings.length === 0) {
    return {
      id: 'feature-coverage',
      status: 'ok',
      message: 'All changed paths have verification plans; no feature was executed.',
      details: { findings },
    };
  }
  const count = findings.length;
  const additionalCount = count - 3;
  const additional = additionalCount > 0
    ? `; ${additionalCount} additional ${additionalCount === 1 ? 'finding' : 'findings'}.`
    : '';
  const message = [
    `${count} feature coverage ${count === 1 ? 'gap' : 'gaps'}: ${findings.slice(0, 3).map(formatFeatureCoverageFinding).join('; ')}${additional}`,
    'Review feature mappings and trusted verification plans.',
  ].join(' ');
  return { id: 'feature-coverage', status: 'warn', message, details: { findings } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const selfDoctorPackageRoot = (() => {
  try {
    return realpathSync(new URL('../..', import.meta.url));
  } catch {
    return undefined;
  }
})();
let cachedSelfDoctorVersion: string | undefined;

function resolvePackageVersion(svegaRoot: string): string | undefined {
  if (selfDoctorPackageRoot !== undefined && svegaRoot === selfDoctorPackageRoot && cachedSelfDoctorVersion !== undefined) {
    return cachedSelfDoctorVersion;
  }
  try {
    const raw: unknown = JSON.parse(readFileSync(join(svegaRoot, 'package.json'), 'utf8'));
    const ver = isRecord(raw) && typeof raw.version === 'string' && raw.version.trim() !== '' ? raw.version.trim() : undefined;
    if (ver !== undefined && selfDoctorPackageRoot !== undefined && svegaRoot === selfDoctorPackageRoot) {
      cachedSelfDoctorVersion = ver;
    }
    return ver;
  } catch {
    return undefined;
  }
}

export async function readRepoConfigText(root: string): Promise<string | undefined> {
  const path = join(root, '.svega.json');
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

export function environmentForHome(homeDir: string | undefined, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (homeDir === undefined) {
    return env.HOME && !env.XDG_CACHE_HOME ? { ...env, XDG_CACHE_HOME: join(env.HOME, '.cache') } : env;
  }
  return {
    ...env, HOME: homeDir, XDG_CONFIG_HOME: undefined, CLAUDE_CONFIG_DIR: undefined, CODEX_HOME: undefined,
    GEMINI_CLI_HOME: undefined, XDG_CACHE_HOME: join(homeDir, '.cache'),
  };
}

function isPathInsideRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export async function listWorktreeRoots(root: string): Promise<readonly string[]> {
  const resolvedRoot = resolve(root);
  const currentEpoch = getGitWorktreeMutationEpoch();
  const turnHit = syncTurnWorktreeRootsMemo.get(resolvedRoot);
  if (turnHit !== undefined && turnHit.epoch === currentEpoch) return turnHit.roots;
  const rememberRoots = (items: readonly string[]): readonly string[] => {
    scheduleSyncTurnFastMemoClear();
    syncTurnWorktreeRootsMemo.set(resolvedRoot, { epoch: getGitWorktreeMutationEpoch(), roots: items });
    return items;
  };
  const dirs = await resolveLocalGitDirs(resolvedRoot);
  if (dirs !== undefined && basename(dirs.commonDir) === '.git') {
    const primaryRoot = dirname(dirs.commonDir);
    const rootReal = resolvedRoot === primaryRoot ? primaryRoot : await prospectivePath(resolvedRoot);
    const resolvedSet = new Set<string>([primaryRoot, rootReal]);
    const wtBase = join(dirs.commonDir, 'worktrees');
    let entries: Dirent[] | undefined;
    try {
      entries = readdirSync(wtBase, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return rememberRoots([...resolvedSet]);
      }
    }
    if (entries !== undefined) {
      try {
        const extraCandidates: string[] = [];
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          const entryDir = join(wtBase, entry.name);
          const gitdirText = readFileSync(join(entryDir, 'gitdir'), 'utf8');
          const wtDotGit = resolve(entryDir, gitdirText.replace(/\r?\n$/, ''));
          const wtRoot = basename(wtDotGit) === '.git' ? dirname(wtDotGit) : wtDotGit;
          if (!resolvedSet.has(wtRoot)) extraCandidates.push(wtRoot);
        }
        for (const resolvedExtra of await Promise.all(extraCandidates.map((path) => prospectivePath(resolve(path))))) {
          resolvedSet.add(resolvedExtra);
        }
        return rememberRoots([...resolvedSet]);
      } catch {
      }
    }
  }
  const registered = await execGit(root, ['worktree', 'list', '--porcelain', '-z']).catch(() => '');
  const worktrees = new Set([root, ...registered.split('\0').filter((row) => row.startsWith('worktree '))
    .map((row) => row.slice('worktree '.length))]);
  return rememberRoots(await Promise.all([...worktrees].map((path) => prospectivePath(resolve(path)))));
}

export async function isInsideAnyGitWorktree(
  targetPath: string,
  preResolved?: { readonly isDirectory: boolean },
): Promise<boolean> {
  const candidate = preResolved !== undefined
    ? targetPath
    : await prospectivePath(resolve(targetPath)).catch(() => resolve(targetPath));
  const isDir = preResolved !== undefined
    ? preResolved.isDirectory
    : (statSync(candidate, { throwIfNoEntry: false })?.isDirectory() ?? false);
  const probeDir = isDir ? candidate : dirname(candidate);
  const wt = await gitWorktreeRoot(probeDir).catch(() => undefined);
  return wt !== undefined;
}

const turnPathRealpathMemo = new Map<string, string>();
const turnPathResolvedTargetMemo = new Map<string, string>();
const turnNonDirResolvedMemo = new Map<string, string>();
const syncTurnWorktreeRootsMemo = new Map<string, { readonly epoch: number; readonly roots: readonly string[] }>();
const syncTurnMissingPathMemo = new Set<string>();
const syncTurnDirListingMemo = new Map<string, ReadonlyMap<string, Dirent> | null>();
let turnPathMemoClearScheduled = false;
let syncTurnFastMemoScheduled = false;
let doctorCliScopeDepth = 0;

function scheduleSyncTurnFastMemoClear(): void {
  if (syncTurnFastMemoScheduled) return;
  syncTurnFastMemoScheduled = true;
  setImmediate(() => {
    syncTurnFastMemoScheduled = false;
    if (doctorCliScopeDepth === 0) syncTurnWorktreeRootsMemo.clear();
    syncTurnMissingPathMemo.clear();
    syncTurnDirListingMemo.clear();
  }).unref();
}

export function clearDoctorTurnCache(): void {
  turnPathRealpathMemo.clear();
  turnPathResolvedTargetMemo.clear();
  turnNonDirResolvedMemo.clear();
  syncTurnWorktreeRootsMemo.clear();
  syncTurnMissingPathMemo.clear();
  syncTurnDirListingMemo.clear();
}

export function enterDoctorCliTurnScope(): void {
  clearDoctorTurnCache();
  doctorCliScopeDepth += 1;
}

export function leaveDoctorCliTurnScope(): void {
  if (doctorCliScopeDepth > 0) doctorCliScopeDepth -= 1;
  clearDoctorTurnCache();
}

function scheduleTurnPathMemoClear(): void {
  if (doctorCliScopeDepth > 0 || turnPathMemoClearScheduled) return;
  turnPathMemoClearScheduled = true;
  setImmediate(() => {
    turnPathMemoClearScheduled = false;
    if (doctorCliScopeDepth === 0) {
      clearDoctorTurnCache();
    }
  }).unref();
}

export async function assertOutsideResolvedWorktrees(roots: readonly string[], ...paths: readonly string[]): Promise<void> {
  if (paths.length === 0 || roots.length === 0) return;
  scheduleTurnPathMemoClear();
  scheduleSyncTurnFastMemoClear();
  const seenTargets = new Set<string>();
  const normalizedTargets: { readonly raw: string; readonly target: string }[] = [];
  const parentCounts = new Map<string, number>();
  for (const path of paths) {
    const target = resolve(path);
    if (seenTargets.has(target)) continue;
    seenTargets.add(target);
    normalizedTargets.push({ raw: path, target });
    const parent = dirname(target);
    parentCounts.set(parent, (parentCounts.get(parent) ?? 0) + 1);
  }
  const missingEntries = syncTurnMissingPathMemo;
  const dirListingMemo = syncTurnDirListingMemo;
  const nonDirResolvedEntries = turnNonDirResolvedMemo;
  const pathRealpathMemo = turnPathRealpathMemo;
  for (const rootDir of roots) {
    pathRealpathMemo.set(rootDir, rootDir);
  }
  const readDirListingCached = (dir: string): ReadonlyMap<string, Dirent> | null => {
    if (dirListingMemo.has(dir)) return dirListingMemo.get(dir) ?? null;
    try {
      const map = new Map<string, Dirent>();
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        map.set(entry.name, entry);
      }
      dirListingMemo.set(dir, map);
      return map;
    } catch {
      dirListingMemo.set(dir, null);
      return null;
    }
  };
  const findDeepestAncestor = (target: string):
    | { readonly anc: string; readonly resolved: string }
    | undefined => {
    let walk = target;
    for (;;) {
      const hit = pathRealpathMemo.get(walk);
      if (hit !== undefined) {
        return { anc: walk, resolved: hit };
      }
      const parent = dirname(walk);
      if (parent === walk) return undefined;
      walk = parent;
    }
  };
  const resolveProspective = async (target: string): Promise<string> => {
    const exactHit = turnPathResolvedTargetMemo.get(target);
    if (exactHit !== undefined) return exactHit;
    const fastAnc = findDeepestAncestor(target);
    if (fastAnc !== undefined) {
      if (fastAnc.anc === target) {
        turnPathResolvedTargetMemo.set(target, fastAnc.resolved);
        return fastAnc.resolved;
      }
      const parts = relative(fastAnc.anc, target).split(sep).filter(Boolean);
      if ((parts.length === 2 || parts.length === 3) && parts[0] === 'repos' && !missingEntries.has(join(fastAnc.anc, 'repos'))) {
        try {
          const resolved = realpathSync(target);
          pathRealpathMemo.set(target, resolved);
          turnPathResolvedTargetMemo.set(target, resolved);
          return resolved;
        } catch (err) {
          const code = typeof err === 'object' && err !== null && 'code' in err
            ? (err as { code?: unknown }).code
            : undefined;
          if (code === 'ENOENT') missingEntries.add(target);
        }
      }
      let cur = fastAnc.anc;
      let curResolved = fastAnc.resolved;
      for (let i = 0; i < parts.length; i += 1) {
        const seg = parts[i];
        if (seg === undefined) break;
        const parentCur = cur;
        cur = join(parentCur, seg);
        if (missingEntries.has(cur)) {
          const out = resolve(curResolved, ...parts.slice(i));
          turnPathResolvedTargetMemo.set(target, out);
          return out;
        }
        const knownNonDir = nonDirResolvedEntries.get(cur);
        if (knownNonDir !== undefined) {
          const out = i === parts.length - 1 ? knownNonDir : resolve(knownNonDir, ...parts.slice(i + 1));
          turnPathResolvedTargetMemo.set(target, out);
          return out;
        }
        if ((parentCounts.get(parentCur) ?? 0) >= 2 || dirListingMemo.has(parentCur)) {
          const listing = readDirListingCached(parentCur);
          if (listing !== null) {
            const dirent = listing.get(seg);
            if (dirent === undefined) {
              missingEntries.add(cur);
              const out = resolve(curResolved, ...parts.slice(i));
              turnPathResolvedTargetMemo.set(target, out);
              return out;
            }
            if (dirent.isSymbolicLink()) {
              const out = await prospectivePath(target);
              turnPathResolvedTargetMemo.set(target, out);
              return out;
            }
            if (dirent.isDirectory()) {
              curResolved = join(curResolved, seg);
              pathRealpathMemo.set(cur, curResolved);
              continue;
            }
            if (
              dirent.isFile()
              || dirent.isFIFO()
              || dirent.isSocket()
              || dirent.isBlockDevice()
              || dirent.isCharacterDevice()
            ) {
              curResolved = join(curResolved, seg);
              nonDirResolvedEntries.set(cur, curResolved);
              const out = i === parts.length - 1 ? curResolved : resolve(curResolved, ...parts.slice(i + 1));
              turnPathResolvedTargetMemo.set(target, out);
              return out;
            }
          }
        }
        const st = lstatSync(cur, { throwIfNoEntry: false });
        if (st === undefined) {
          missingEntries.add(cur);
          const out = resolve(curResolved, ...parts.slice(i));
          turnPathResolvedTargetMemo.set(target, out);
          return out;
        }
        if (st.isSymbolicLink()) {
          const out = await prospectivePath(target);
          turnPathResolvedTargetMemo.set(target, out);
          return out;
        }
        curResolved = join(curResolved, seg);
        if (st.isDirectory()) {
          pathRealpathMemo.set(cur, curResolved);
        } else {
          nonDirResolvedEntries.set(cur, curResolved);
          const out = i === parts.length - 1 ? curResolved : resolve(curResolved, ...parts.slice(i + 1));
          turnPathResolvedTargetMemo.set(target, out);
          return out;
        }
      }
      turnPathResolvedTargetMemo.set(target, curResolved);
      return curResolved;
    }
    let cur = target;
    for (;;) {
      const cached = pathRealpathMemo.get(cur);
      if (cached !== undefined) {
        const out = cur === target ? cached : resolve(cached, relative(cur, target));
        turnPathResolvedTargetMemo.set(target, out);
        return out;
      }
      if (!missingEntries.has(cur)) {
        try {
          const resolved = realpathSync(cur);
          pathRealpathMemo.set(cur, resolved);
          const out = cur === target ? resolved : resolve(resolved, relative(cur, target));
          turnPathResolvedTargetMemo.set(target, out);
          return out;
        } catch (err) {
          const code = typeof err === 'object' && err !== null && 'code' in err
            ? (err as { code?: unknown }).code
            : undefined;
          if (code === 'ENOENT') {
            missingEntries.add(cur);
          } else if (code !== 'ENOTDIR') {
            break;
          }
        }
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    const out = await prospectivePath(target);
    turnPathResolvedTargetMemo.set(target, out);
    return out;
  };
  for (const { raw, target } of normalizedTargets) {
    const resolvedPath = await resolveProspective(target);
    if (roots.some((worktree) => isPathInsideRoot(worktree, resolvedPath))) {
      throw new Error(`Svega state must be outside the target repository worktrees: ${raw}`);
    }
  }
}

export async function assertOutsideWorktree(root: string, ...paths: readonly string[]): Promise<void> {
  if (paths.length === 0) return;
  const roots = await listWorktreeRoots(root);
  await assertOutsideResolvedWorktrees(roots, ...paths);
}

export async function inspectUpgradeState(options: InspectUpgradeOptions): Promise<UpgradeInspectionState> {
  return inspectUpgradeStateInternal(options);
}

interface PrecomputedDoctorUpgradeContext {
  readonly worktree: string | undefined;
  readonly worktreeRoot: string;
  readonly globalResult:
    | { readonly ok: true; readonly value: Awaited<ReturnType<typeof loadSvegaConfig>> }
    | { readonly ok: false; readonly error: unknown };
  readonly overlay: RepoOverlayConfig | undefined;
  readonly remoteUrl: string;
  readonly pkgRaw: unknown;
  readonly packRegistryResult:
    | { readonly ok: true; readonly registrations: readonly PackRegistration[] }
    | { readonly ok: false; readonly error: unknown };
  readonly stack: StackId;
  readonly skills: SkillEcosystemReport;
  readonly harnesses: readonly HarnessStatus[];
}

async function inspectUpgradeStateInternal(
  options: InspectUpgradeOptions,
  precomputed?: PrecomputedDoctorUpgradeContext,
): Promise<UpgradeInspectionState> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const env = environmentForHome(options.homeDir, options.env ?? ambientEnv());
  const homeDir = options.homeDir ?? env.HOME ?? homedir();
  const svegaRoot = options.svegaRoot ?? fileURLToPath(new URL('../../', import.meta.url));
  const configDir = defaultSvegaConfigDir(options.homeDir ?? (env.XDG_CONFIG_HOME ? undefined : homeDir), env);
  const configPath = join(configDir, 'config.json');
  const worktree = precomputed !== undefined
    ? precomputed.worktree
    : options.preResolvedWorktreeRoot !== undefined
      ? options.preResolvedWorktreeRoot
      : await gitWorktreeRoot(cwd).then((root) => realpath(root)).catch(() => undefined);
  const worktreeRoot = precomputed?.worktreeRoot ?? worktree ?? await realpath(cwd);

  let registrations: readonly PackRegistration[] = [];
  let registryError: string | undefined;
  let global: Awaited<ReturnType<typeof loadSvegaConfig>>;
  let overlay: RepoOverlayConfig | undefined;
  let remoteUrl: string;
  let pkgRaw: unknown;
  if (precomputed !== undefined) {
    if (!precomputed.globalResult.ok) throw precomputed.globalResult.error;
    global = precomputed.globalResult.value;
    overlay = precomputed.overlay;
    remoteUrl = precomputed.remoteUrl;
    pkgRaw = precomputed.pkgRaw;
    if (precomputed.packRegistryResult.ok) {
      registrations = precomputed.packRegistryResult.registrations;
    } else {
      const error = precomputed.packRegistryResult.error;
      registryError = error instanceof Error ? error.message : String(error);
    }
  } else {
    [global, overlay, remoteUrl, pkgRaw] = await Promise.all([
      loadSvegaConfig(configPath),
      worktree === undefined ? undefined : readRepoOverlayConfig(worktree).catch(() => undefined),
      worktree === undefined ? '' : readRemoteOriginUrlFast(worktree, homeDir, env),
      worktree === undefined ? undefined : readJsonIfExists(join(worktree, 'package.json')).catch(() => undefined),
    ]);
    try {
      registrations = await loadPackRegistry(join(configDir, 'packs.json'));
    } catch (error) {
      registryError = error instanceof Error ? error.message : String(error);
    }
  }
  const worktreeRoots = worktree === undefined || registrations.length === 0 ? [] : await listWorktreeRoots(worktree);

  const packageName = isRecord(pkgRaw) && typeof pkgRaw.name === 'string' ? pkgRaw.name : undefined;
  const identity = worktree === undefined
    ? undefined
    : repoIdentity({ root: worktree, remoteUrl, ...(packageName === undefined ? {} : { packageName }) });
  const repoInfo = identity === undefined
    ? undefined
    : { ...(identity.org === undefined ? {} : { org: identity.org }), name: identity.repoName };
  const repoSlug = identity === undefined
    ? undefined
    : identity.org !== undefined
      ? `${identity.org}/${identity.repoName}`
      : identity.repoName;

  const scope: UpgradeScope = options.allPacks
    ? {
        kind: 'all-packs',
        ...(repoSlug === undefined ? {} : { repoSlug }),
        ...(worktree === undefined ? {} : { worktreeRoot: worktree }),
      }
    : worktree !== undefined && repoSlug !== undefined
      ? { kind: 'repository', repoSlug, worktreeRoot: worktree }
      : { kind: 'installation' };

  const stack = overlay?.stack ?? precomputed?.stack ?? detectStack(worktreeRoot);
  const cache = resolveCachePaths(stack, computeWorktreeId(worktreeRoot), env);
  const dependencies = isRecord(pkgRaw)
    ? ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'].flatMap((key) => {
      const group = pkgRaw[key];
      return isRecord(group) ? Object.keys(group) : [];
    })
    : [];

  const skills = precomputed?.skills ?? discoverSkillEcosystem({ homeDir, env, svegaRoot });
  const pstack = resolvePstackConfig({
    detected: skills.hasPstack,
    env,
    ...(global.source === 'file' ? { globalMode: global.config.pstack.mode } : {}),
    ...(overlay?.pstack === undefined ? {} : { repoEnabled: overlay.pstack.enabled }),
    ...(skills.pstackSkillPath === undefined ? {} : { skillPath: skills.pstackSkillPath }),
    ...(skills.pstackAdapterPath === undefined ? {} : { adapterPath: skills.pstackAdapterPath }),
  });

  const harnesses = precomputed?.harnesses ?? inspectHarnessStatuses({
    homeDir,
    env,
    svegaRoot,
    currentVersion: options.currentVersion,
    ...(options.svegaBin === undefined ? {} : { svegaBin: options.svegaBin }),
  });

  let cachedMatchFiles: readonly string[] | undefined;
  const getMatchFiles = async (): Promise<readonly string[]> => {
    if (cachedMatchFiles !== undefined) return cachedMatchFiles;
    cachedMatchFiles = worktree === undefined
      ? []
      : (await tryListWorktreeFilesFast(worktree, 'cached-and-others'))
        ?? (await execGit(worktree, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']).catch(() => ''))
          .split('\0').filter(Boolean);
    return cachedMatchFiles;
  };

  const inspectedPacks: InspectedUpgradePack[] = [];
  let outOfScopePackCount = 0;

  if (scope.kind === 'installation') {
    outOfScopePackCount = registrations.length;
  } else {
    for (const registration of registrations) {
      const parsed = parsePackSource(registration.source, worktreeRoot);
      let kind: 'local-external' | 'in-repo' | 'remote';
      let localPath: string | undefined;
      let isDirectory = false;
      let skipReason: string | undefined;

      if (parsed.kind === 'in-repo') {
        kind = 'in-repo';
        localPath = parsed.path;
        isDirectory = statSync(parsed.path, { throwIfNoEntry: false })?.isDirectory() ?? false;
      } else if (parsed.kind === 'file') {
        localPath = parsed.path;
        const resolvedLocal = await prospectivePath(resolve(parsed.path)).catch(() => resolve(parsed.path));
        isDirectory = statSync(resolvedLocal, { throwIfNoEntry: false })?.isDirectory() ?? false;
        const insideRepo = worktreeRoots.some((wt) => isPathInsideRoot(wt, resolvedLocal))
          || await isInsideAnyGitWorktree(resolvedLocal, { isDirectory })
          || (
            isDirectory
            && (lstatSync(join(resolvedLocal, 'svega-pack.json'), { throwIfNoEntry: false })?.isSymbolicLink() ?? false)
            && await isInsideAnyGitWorktree(join(resolvedLocal, 'svega-pack.json'))
          );
        if (insideRepo) {
          kind = 'in-repo';
        } else if (isDirectory) {
          kind = 'local-external';
        } else {
          kind = 'remote';
          skipReason = 'Local archive or single-file rule set cannot be rewritten in place; update the source and run svega pack sync --update-all-checksums.';
        }
      } else {
        kind = 'remote';
      }

      let rawManifest: unknown;
      let manifest: PolicyPackManifest | undefined;
      let pinMismatchError: string | undefined;
      let packReadError: string | undefined;

      if (localPath !== undefined && isDirectory) {
        const actualSha = await computeDirectorySha256(localPath).catch(() => undefined);
        if (registration.sha256 === undefined) {
          pinMismatchError = `Pack ${registration.id} is missing a SHA-256 pin. Run: svega pack sync`;
        } else if (actualSha === undefined) {
          packReadError = `Could not hash policy pack directory ${localPath}.`;
        } else if (actualSha !== registration.sha256.toLowerCase()) {
          pinMismatchError = `SHA-256 mismatch for pack ${registration.id}: expected ${registration.sha256.toLowerCase()}, got ${actualSha}. The pack changed after it was pinned. Review the diff, then run: svega pack sync --update-all-checksums`;
        }
        try {
          rawManifest = await readJsonIfExists(join(localPath, 'svega-pack.json'));
          if (rawManifest === undefined && pinMismatchError === undefined && packReadError === undefined) {
            packReadError = `Missing manifest at ${join(localPath, 'svega-pack.json')}`;
          }
        } catch (error) {
          if (pinMismatchError === undefined && packReadError === undefined) {
            packReadError = `Could not read manifest for pack ${registration.id}: ${error instanceof Error ? error.message : String(error)}`;
          }
        }
        if (rawManifest !== undefined) {
          try {
            manifest = validatePolicyPack(rawManifest);
          } catch {
            manifest = undefined;
          }
        }
      } else {
        try {
          if (registration.sha256 === undefined) {
            pinMismatchError = `Pack ${registration.id} is missing a SHA-256 pin. Run: svega pack sync`;
          } else {
            const resolved = await resolvePackSourceReadOnly(registration, {
              cachePacksDir: cache.packsDir,
              ...(worktree === undefined ? {} : { worktreeRoot: worktree }),
            });
            manifest = resolved.manifest;
            rawManifest = resolved.manifest;
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (message.includes('SHA-256 mismatch')) {
            pinMismatchError = message;
          } else {
            packReadError = message;
          }
        }
      }

      if (
        scope.kind === 'repository'
        && worktree !== undefined
        && identity !== undefined
        && manifest !== undefined
        && pinMismatchError === undefined
        && packReadError === undefined
      ) {
        const matchFiles = manifest.match?.files?.length ? await getMatchFiles() : [];
        const matchContext = {
          cwd: worktree,
          stack,
          repoName: identity.repoName,
          dependencies,
          files: matchFiles,
          ...(identity.org === undefined ? {} : { org: identity.org }),
        };
        if (!matchesPack(manifest, matchContext)) {
          outOfScopePackCount += 1;
          continue;
        }
      }

      const rawVersion = isRecord(rawManifest)
        ? (!('version' in rawManifest) && 'schemaVersion' in rawManifest ? rawManifest.schemaVersion : rawManifest.version)
        : undefined;
      const hasFutureSchema = typeof rawVersion === 'number'
        && Number.isSafeInteger(rawVersion)
        && rawVersion > CURRENT_PACK_SCHEMA_VERSION;
      const minVersion = manifest?.minVegaVersion
        ?? (isRecord(rawManifest) && typeof rawManifest.minVegaVersion === 'string' ? rawManifest.minVegaVersion : undefined);
      const hasMinVersionError = minVersion !== undefined
        && isValidSemver(minVersion)
        && isValidSemver(options.currentVersion)
        && compareSemver(options.currentVersion, minVersion) < 0;

      const inferredRepoSlug = scope.kind === 'all-packs' ? undefined : repoSlug;
      let bootstrapState: BootstrapState | undefined;
      let bootstrapProposal: BootstrapProposal | undefined;
      let bootstrapWritten: readonly string[] = [];
      let preparedChange: PreparedRuleSetChange | undefined;

      if (
        kind === 'local-external'
        && localPath !== undefined
        && isDirectory
        && pinMismatchError === undefined
        && packReadError === undefined
        && !hasFutureSchema
        && !hasMinVersionError
        && rawManifest !== undefined
      ) {
        let migrated: ReturnType<typeof migratePackManifest> | undefined;
        try {
          migrated = migratePackManifest(rawManifest, {
            ...(inferredRepoSlug === undefined ? {} : { repoIdentity: inferredRepoSlug }),
          });
        } catch (error) {
          packReadError = error instanceof Error ? error.message : String(error);
        }

        if (migrated !== undefined) {
          let nextManifest = migrated.manifest;
          const didMigrate = migrated.changed;
          let didBootstrap = false;
          let nextBootstrapState: BootstrapState | undefined;
          let bootstrapStatePath: string | undefined;

          const effectiveScope = registration.scope ?? nextManifest.scope;
          const exclusiveBinding = worktree !== undefined
            && repoInfo !== undefined
            && isExclusiveRepoBinding(nextManifest, repoInfo, effectiveScope);

          if (
            !options.skipBootstrap
            && worktree !== undefined
            && repoInfo !== undefined
            && exclusiveBinding
            && isValidBootstrapPackId(nextManifest.id)
          ) {
            const statePath = join(configDir, 'bootstrap', `${nextManifest.id}.json`);
            const rawState = await readJsonIfExists(statePath).catch(() => undefined);
            bootstrapState = parseBootstrapState(rawState);
            bootstrapProposal = scanRepository({
              worktreeRoot: worktree,
              repo: repoInfo,
              existing: nextManifest,
              ...(bootstrapState === undefined ? {} : { applied: bootstrapState }),
              pstackEnabled: pstack.enabled,
              packId: nextManifest.id,
            });
            const built = buildBootstrapManifest(bootstrapProposal, { include: [], exclude: [] }, {
              existing: nextManifest,
              ...(bootstrapState === undefined ? {} : { applied: bootstrapState }),
              bootstrapVersion: options.currentVersion,
            });
            bootstrapWritten = built.written;
            if (built.written.length > 0) {
              nextManifest = built.manifest;
              didBootstrap = true;
              nextBootstrapState = built.state;
              bootstrapStatePath = statePath;
            }
          }

          if ((didMigrate || didBootstrap) && registration.sha256 !== undefined) {
            preparedChange = {
              packId: registration.id,
              localPath,
              manifestPath: join(localPath, 'svega-pack.json'),
              expectedSha256: registration.sha256.toLowerCase(),
              nextManifest,
              didMigrate,
              migrationChanges: migrated.changes,
              didBootstrap,
              bootstrapWritten,
              ...(bootstrapStatePath === undefined ? {} : { bootstrapStatePath }),
              ...(nextBootstrapState === undefined ? {} : { nextBootstrapState }),
              addedCheckOrTest: bootstrapWritten.some((itemId) => itemId.startsWith('check:') || itemId.startsWith('test:')),
            };
          }
        }
      }

      const findings = diagnosePackUpgrade({
        registration,
        isLocalExternal: kind === 'local-external',
        ...(rawManifest === undefined ? {} : { rawManifest }),
        ...(manifest === undefined ? {} : { manifest }),
        ...(pinMismatchError === undefined ? {} : { pinMismatchError }),
        ...(packReadError === undefined ? {} : { packReadError }),
        currentVersion: options.currentVersion,
        ...(inferredRepoSlug === undefined ? {} : { repoIdentity: inferredRepoSlug }),
        ...(bootstrapProposal === undefined ? {} : { bootstrapProposal }),
        bootstrapWritten,
        ...(bootstrapState === undefined ? {} : { bootstrapState }),
      });

      inspectedPacks.push({
        registration,
        kind,
        ...(localPath === undefined ? {} : { localPath }),
        isDirectory,
        ...(rawManifest === undefined ? {} : { rawManifest }),
        ...(manifest === undefined ? {} : { manifest }),
        ...(pinMismatchError === undefined ? {} : { pinMismatchError }),
        ...(packReadError === undefined ? {} : { packReadError }),
        ...(bootstrapState === undefined ? {} : { bootstrapState }),
        ...(bootstrapProposal === undefined ? {} : { bootstrapProposal }),
        ...(preparedChange === undefined ? {} : { preparedChange }),
        findings,
        ...(skipReason === undefined ? {} : { skipReason }),
      });
    }
  }

  const summaries: readonly UpgradePackSummary[] = inspectedPacks.map((pack) => ({
    id: pack.registration.id,
    source: pack.registration.source,
    kind: pack.kind,
    findings: pack.findings,
    ...(pack.skipReason === undefined ? {} : { skipReason: pack.skipReason }),
    ...(pack.preparedChange === undefined ? {} : { preparedChange: pack.preparedChange }),
  }));

  const { plan, preparedUnits, skippedActions } = buildUpgradeReconciliation({
    currentVersion: options.currentVersion,
    configExists: global.source === 'file',
    configPath,
    ...(global.config.lastInitVersion === undefined ? {} : { lastInitVersion: global.config.lastInitVersion }),
    harnesses,
    packs: summaries,
    scope,
    outOfScopePackCount,
    ...(registryError === undefined ? {} : { registryError }),
    ...(options.skipHarnesses === undefined ? {} : { skipHarnesses: options.skipHarnesses }),
    ...(options.skipBootstrap === undefined ? {} : { skipBootstrap: options.skipBootstrap }),
  });

  return {
    plan,
    preparedUnits,
    skippedActions,
    scope,
    packs: inspectedPacks,
    harnesses,
    config: global.config,
    configSource: global.source,
    configPath,
    inRepo: worktree !== undefined,
    worktreeRoot,
    ...(repoInfo === undefined ? {} : { repoInfo }),
    ...(repoSlug === undefined ? {} : { repoIdentity: repoSlug }),
    pstackEnabled: pstack.enabled,
    ...(registryError === undefined ? {} : { registryError }),
  };
}

function inspectTsconfigStrictness(worktreeRoot: string, stack: ReturnType<typeof detectStack>): DoctorCheck | undefined {
  const audit = auditTsconfigStrictness(worktreeRoot);
  if (stack !== 'node-ts' && !audit.configFound) return undefined;
  const id = 'tsconfig-strictness';
  if (audit.configFound && audit.missingFlags.length === 0) {
    return { id, status: 'ok', message: 'tsconfig.json strictness 100/100 (all strict flags enabled)', details: audit };
  }
  if (!audit.configFound) {
    return { id, status: 'warn', message: 'tsconfig.json not found — strictness 0/100', details: audit };
  }
  return {
    id,
    status: 'warn',
    message: `tsconfig.json strictness ${audit.score}/100 — missing: ${audit.missingFlags.join(', ')}`,
    details: audit,
  };
}

async function inspectRepoHygiene(worktreeRoot: string): Promise<DoctorCheck> {
  const id = 'repo-hygiene';
  let report;
  try {
    report = await auditRepoHygiene({ worktreeRoot });
  } catch (error) {
    return { id, status: 'warn', message: `repo hygiene check failed: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (report.score >= 80) {
    return {
      id,
      status: 'ok',
      message: `repo hygiene ${report.score}/100 (${report.sourceFileCount} source, ${report.testFileCount} test, ${report.suppressionCount} suppressions)`,
      details: report,
    };
  }
  return {
    id,
    status: 'warn',
    message: `repo hygiene ${report.score}/100 — ${report.oversizedFiles.length} oversized, ${report.suppressionCount} suppressions, depcruise=${report.hasDepcruiseConfig ? 'yes' : 'no'}`,
    details: report,
  };
}

export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const env = environmentForHome(options.homeDir, options.env ?? ambientEnv());
  const homeDir = options.homeDir ?? env.HOME ?? homedir();
  const svegaRoot = options.svegaRoot ?? fileURLToPath(new URL('../../', import.meta.url));
  const currentVersion = options.currentVersion ?? resolvePackageVersion(svegaRoot);
  const configDir = defaultSvegaConfigDir(options.homeDir ?? (env.XDG_CONFIG_HOME ? undefined : homeDir), env);
  const worktree = await gitWorktreeRoot(cwd).then((root) => realpath(root)).catch(() => undefined);
  const worktreeRoot = worktree ?? await realpath(cwd);
  const runtime: RuntimeIdentity = process.argv[1] === undefined
    ? { entryRealpath: null, status: 'unavailable', build: null }
    : await inspectRuntimeIdentity(svegaRoot, process.argv[1]);
  const [rawRepoConfigResult, projectConfig, remoteUrl, globalConfigResult, packRegistryResult, pkgRaw] = await Promise.all([
    worktree === undefined
      ? Promise.resolve({ ok: true as const, raw: undefined as string | undefined })
      : readRepoConfigText(worktree).then(
        (raw) => ({ ok: true as const, raw }),
        (error: unknown) => ({ ok: false as const, error }),
      ),
    loadProjectScopeConfig(join(configDir, 'projects.json')).catch(() => undefined),
    worktree === undefined ? Promise.resolve('') : readRemoteOriginUrlFast(worktree, homeDir, env),
    loadSvegaConfig(join(configDir, 'config.json')).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    ),
    loadPackRegistry(join(configDir, 'packs.json')).then(
      (registrations) => ({ ok: true as const, registrations }),
      (error: unknown) => ({ ok: false as const, error }),
    ),
    worktree === undefined ? Promise.resolve(undefined) : readJsonIfExists(join(worktree, 'package.json')).catch(() => undefined),
  ]);
  const overlayResult:
    | { readonly ok: true; readonly overlay: RepoOverlayConfig | undefined }
    | { readonly ok: false; readonly error: unknown } = !rawRepoConfigResult.ok
    ? rawRepoConfigResult
    : rawRepoConfigResult.raw === undefined
      ? { ok: true, overlay: undefined }
      : (() => {
        try {
          return { ok: true as const, overlay: parseRepoOverlayConfig(rawRepoConfigResult.raw, join(worktreeRoot, '.svega.json')) };
        } catch (error) {
          return { ok: false as const, error };
        }
      })();
  const overlay = overlayResult.ok ? overlayResult.overlay : undefined;
  const scope = matchWorkspaceScope({
    cwd: worktreeRoot, remoteUrl, hasOverlayFile: overlay !== undefined,
    ...(projectConfig === undefined ? {} : { config: projectConfig.config }),
  });
  const stack = overlay?.stack ?? (scope.managed ? scope.stack : undefined) ?? detectStack(worktreeRoot);
  const cache = resolveCachePaths(stack, computeWorktreeId(worktreeRoot), env);
  const check = async (id: DoctorCheck['id'], inspect: () => Promise<Omit<DoctorCheck, 'id'>>): Promise<DoctorCheck> => {
    try {
      return { id, ...await inspect() };
    } catch (error) {
      return { id, status: 'error', message: error instanceof Error ? error.message : String(error) };
    }
  };
  let cachedHarnesses: readonly HarnessStatus[] | undefined;
  const getHarnesses = (): readonly HarnessStatus[] => {
    if (cachedHarnesses === undefined) {
      cachedHarnesses = inspectHarnessStatuses({
        homeDir,
        env,
        svegaRoot,
        ...(options.svegaBin === undefined ? {} : { svegaBin: options.svegaBin }),
        ...(currentVersion === undefined ? {} : { currentVersion }),
      });
    }
    return cachedHarnesses;
  };
  let cachedSkills: SkillEcosystemReport | undefined;
  const getSkills = (): SkillEcosystemReport => {
    if (cachedSkills === undefined) {
      cachedSkills = discoverSkillEcosystem({ homeDir, env, svegaRoot });
    }
    return cachedSkills;
  };
  const baseChecks = await Promise.all([
    check('baseline', async () => {
      if (worktree === undefined) return { status: 'warn', message: 'Run inside a Git worktree to check baseline readiness.' };
      const fastHead = await tryResolveLooseCommit(worktree, 'HEAD');
      const sha = typeof fastHead === 'string'
        ? fastHead
        : fastHead === null
          ? undefined
          : await execGit(worktree, ['rev-parse', '--verify', 'HEAD^{commit}']).then((value) => value.trim()).catch(() => undefined);
      if (sha === undefined) return { status: 'warn', message: 'Create an initial Git commit to establish a baseline.' };
      const path = join(cache.baselineDir, `${sha}.json`);
      const baseline = await loadBaseline(path);
      return baseline === undefined
        ? { status: 'warn', message: 'No baseline for HEAD. Run svega baseline record.', details: { path } }
        : { status: 'ok', message: `${baseline.fingerprints.length} baseline fingerprints`, details: { path } };
    }),
    check('harnesses', async () => {
      const details = getHarnesses();
      const detected = details.filter((status) => status.detected);
      const ready = detected.filter(({
        hookInstalled, hookDriftReasons, hookConflicts, skillPaths, missingSkills, brokenSkills,
        staleSkills, modifiedSkills, retiredSkills,
      }) =>
        hookInstalled
        && (hookDriftReasons?.length ?? 0) === 0
        && (hookConflicts?.length ?? 0) === 0
        && (missingSkills?.length ?? 0) === 0
        && (brokenSkills?.length ?? 0) === 0
        && skillPaths.length > 0
        && skillPaths.every((path) => statSync(join(path, 'SKILL.md'), { throwIfNoEntry: false })?.isFile())
        && (staleSkills?.length ?? 0) === 0
        && (modifiedSkills?.length ?? 0) === 0
        && (retiredSkills?.length ?? 0) === 0);
      return {
        status: detected.length && ready.length === detected.length ? 'ok' : 'warn',
        message: `${ready.length} of ${detected.length} detected harnesses have hooks and skills`, details,
      };
    }),
    check('orchestrators', async () => {
      const details = detectOrchestrators({ homeDir, env });
      return {
        status: details.some(({ kind, available }) => kind === 'git-worktree' && available) ? 'ok' : 'error',
        message: details.filter(({ available }) => available).map(({ kind }) => kind).join(', ') || 'Git was unavailable',
        details,
      };
    }),
    check('locks', async () => {
      const details = (await Promise.all([cache.lockDir, join(configDir, 'locks'), join(configDir, 'harnesses')]
        .map((path) => listStaleLocks(path)))).flat();
      return { status: details.length ? 'warn' : 'ok', message: [`${details.length} stale locks`, ...details].join('\n    '), details };
    }),
    check('trust', async () => {
      const raw = worktree !== undefined
        ? (rawRepoConfigResult.ok ? rawRepoConfigResult.raw : await Promise.reject(rawRepoConfigResult.error))
        : await readRepoConfigText(worktreeRoot);
      const [store, primaryRoot] = await Promise.all([
        loadTrustStore(join(configDir, 'trust.json')),
        gitPrimaryRepoRoot(worktreeRoot),
      ]);
      const details = evaluateRepoTrust({
        repoRoot: worktreeRoot,
        configHash: computeConfigHash(raw ?? ''),
        hasExecutableConfig: raw !== undefined,
        store,
        ...(primaryRoot === undefined ? {} : { fallbackRepoRoots: [primaryRoot] }),
      });
      return { status: details.status === 'untrusted' || details.status === 'changed' ? 'warn' : 'ok', message: details.status, details };
    }),
    check('pstack', async () => {
      const skills = getSkills();
      if (!globalConfigResult.ok) throw globalConfigResult.error;
      const global = globalConfigResult.value;
      if (worktree !== undefined && !overlayResult.ok) throw overlayResult.error;
      const repoOverlay = worktree === undefined ? undefined : overlay;
      const details = resolvePstackConfig({
        detected: skills.hasPstack, env,
        ...(global.source === 'file' && { globalMode: global.config.pstack.mode }),
        ...(options.pstackMode !== undefined && { cliMode: options.pstackMode }),
        ...(repoOverlay?.pstack !== undefined && { repoEnabled: repoOverlay.pstack.enabled }),
        ...(skills.pstackSkillPath !== undefined && { skillPath: skills.pstackSkillPath }),
        ...(skills.pstackAdapterPath !== undefined && { adapterPath: skills.pstackAdapterPath }),
      });
      return {
        status: details.enabled && !details.detected ? 'warn' : 'ok',
        message: `${details.mode}, ${details.enabled ? 'enabled' : 'disabled'}, ${details.detected ? 'detected' : 'undetected'}`, details,
      };
    }),
    check('packs', async () => {
      if (!packRegistryResult.ok) throw packRegistryResult.error;
      const registrations = packRegistryResult.registrations;
      const hasOverlayCapabilities = Boolean(
        overlay?.checks?.length || Object.keys(overlay?.tests ?? {}).length || overlay?.packs?.length || overlay?.filePatternChecks?.length,
      );
      if (registrations.length === 0) {
        if (worktree !== undefined && !hasOverlayCapabilities) {
          return {
            status: 'warn',
            message: `0 registered policy packs, none applies to this repository. Run: ${SETUP_NEXT_STEP}`,
            details: [],
          };
        }
        return { status: 'ok', message: `${registrations.length} registered policy packs`, details: registrations };
      }
      await assertOutsideWorktree(worktreeRoot, cache.packsDir);
      const resolvedPacks = await Promise.all(registrations.map(async (registration) => {
        try {
          if (registration.sha256 === undefined) throw new Error('Missing SHA-256 pin. Run: svega pack sync');
          const { manifest } = await resolvePackSourceReadOnly(registration, { cachePacksDir: cache.packsDir, worktreeRoot });
          if (currentVersion !== undefined) assertMinVegaVersion(manifest, currentVersion);
          return { id: registration.id, valid: true as const, manifestId: manifest.id, manifest };
        } catch (error) {
          return { id: registration.id, valid: false as const, error: error instanceof Error ? error.message : String(error) };
        }
      }));
      if (worktree === undefined) {
        const details = resolvedPacks.map((pack) => pack.valid
          ? { id: pack.id, valid: true, manifestId: pack.manifestId }
          : { id: pack.id, valid: false, error: pack.error });
        const valid = details.filter((pack) => pack.valid).length;
        return {
          status: valid === registrations.length ? 'ok' : 'error',
          message: [
            `${valid} of ${registrations.length} registered policy packs valid`,
            ...details.filter((pack) => !pack.valid).map((pack) => `${pack.id} — ${pack.error}`),
          ].join('\n    '),
          details,
        };
      }
      const manifestJson = pkgRaw;
      const manifestRecord = isRecord(manifestJson) ? manifestJson : undefined;
      const packageName = typeof manifestRecord?.name === 'string' ? manifestRecord.name : undefined;
      const dependencies = manifestRecord === undefined ? [] : ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']
        .flatMap((key) => {
          const group = manifestRecord[key];
          return isRecord(group) ? Object.keys(group) : [];
        });
      const needsFiles = resolvedPacks.some((pack) => pack.valid && pack.manifest.match?.files?.length);
      const matchFiles = needsFiles
        ? (await tryListWorktreeFilesFast(worktree, 'cached-and-others'))
          ?? (await execGit(worktree, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']).catch(() => '')).split('\0').filter(Boolean)
        : [];
      const identity = repoIdentity({
        root: worktree, remoteUrl, ...(packageName === undefined ? {} : { packageName }),
      });
      const matchContext = {
        cwd: worktree, stack, repoName: identity.repoName, dependencies, files: matchFiles,
        ...(identity.org === undefined ? {} : { org: identity.org }),
      };
      const details = resolvedPacks.map((pack) => pack.valid
        ? { id: pack.id, valid: true, manifestId: pack.manifestId, applies: matchesPack(pack.manifest, matchContext) }
        : { id: pack.id, valid: false, error: pack.error, applies: false });
      const valid = details.filter((pack) => pack.valid).length;
      const applied = details.filter((pack) => pack.applies).length;
      if (valid < registrations.length) {
        return {
          status: 'error',
          message: [
            `${valid} of ${registrations.length} registered policy packs valid`,
            ...details.filter((pack) => !pack.valid).map((pack) => `${pack.id} — ${pack.error}`),
          ].join('\n    '),
          details,
        };
      }
      if (applied === 0 && !hasOverlayCapabilities) {
        return {
          status: 'warn',
          message: `${registrations.length} registered policy packs, none applies to this repository. Run: ${SETUP_NEXT_STEP}`,
          details,
        };
      }
      return {
        status: 'ok',
        message: `${valid} of ${registrations.length} registered policy packs valid, ${applied} apply to this repository`,
        details,
      };
    }),
    check('upgrade', async () => {
      if (currentVersion === undefined) return { status: 'ok', message: 'version unknown' };
      const { plan } = await inspectUpgradeStateInternal({
        cwd,
        env,
        svegaRoot,
        currentVersion,
        ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
        ...(options.svegaBin === undefined ? {} : { svegaBin: options.svegaBin }),
      }, {
        worktree,
        worktreeRoot,
        globalResult: globalConfigResult,
        overlay,
        remoteUrl,
        pkgRaw,
        packRegistryResult,
        stack,
        skills: getSkills(),
        harnesses: getHarnesses(),
      });
      if (plan.upToDate) {
        return { status: 'ok', message: `up to date (${currentVersion})`, details: plan };
      }
      const reconciliation = plan.reconciliation;
      const autoCount = reconciliation?.autoCount ?? plan.actions.length;
      const manualCount = (reconciliation?.manualCount ?? 0) + (reconciliation?.unavailableCount ?? 0);
      const status = plan.findings.some((finding) => finding.severity === 'error') ? 'error' : 'warn';
      if (autoCount > 0 && manualCount === 0) {
        return {
          status,
          message: `${autoCount} ${autoCount === 1 ? 'update' : 'updates'} available for ${currentVersion}. Run: ${plan.next}`,
          details: plan,
        };
      }
      if (autoCount > 0 && manualCount > 0) {
        return {
          status,
          message: `${autoCount} automatic ${autoCount === 1 ? 'update' : 'updates'}, ${manualCount} manual ${manualCount === 1 ? 'item' : 'items'} for ${currentVersion}. Run: ${plan.next}`,
          details: plan,
        };
      }
      return {
        status,
        message: `${manualCount || plan.findings.length} manual ${(manualCount || plan.findings.length) === 1 ? 'item' : 'items'} need attention. Run: ${plan.next}`,
        details: plan,
      };
    }),
  ]);
  const modelCheck = await inspectDoctorModels({
    worktreeRoot,
    worktree,
    cachePacksDir: cache.packsDir,
    stack,
    remoteUrl,
    env,
    registrations: packRegistryResult.ok ? packRegistryResult.registrations : [],
    pkgRaw,
    ...(options.formalTypedExecutor === undefined ? {} : { formalTypedExecutor: options.formalTypedExecutor }),
  });
  const tsconfigCheck = worktree === undefined ? undefined : inspectTsconfigStrictness(worktreeRoot, stack);
  const hygieneCheck = worktree !== undefined && stack === 'node-ts'
    ? await inspectRepoHygiene(worktreeRoot)
    : undefined;
  const checks = [...baseChecks, modelCheck, tsconfigCheck, hygieneCheck].filter((result) => result !== undefined);
  const status = checks.some((result) => result.status === 'error') ? 'error'
    : checks.some((result) => result.status === 'warn') ? 'warn' : 'ok';
  return { worktreeRoot, checks, status, runtime };
}

async function inspectDoctorModels(params: {
  readonly worktreeRoot: string;
  readonly worktree: string | undefined;
  readonly cachePacksDir: string;
  readonly stack: ReturnType<typeof detectStack>;
  readonly remoteUrl: string;
  readonly env: NodeJS.ProcessEnv;
  readonly registrations: readonly PackRegistration[];
  readonly pkgRaw: unknown;
  readonly formalTypedExecutor?: FormalTypedExecutor;
}): Promise<DoctorCheck | undefined> {
  const { worktreeRoot, worktree, cachePacksDir, stack, remoteUrl, env, registrations, pkgRaw, formalTypedExecutor } = params;
  const repositoryModelDirs: string[] = [];
  const packFormalDirs: { readonly dir: string; readonly packId?: string; readonly packScope?: PackLayer }[] = [];
  const requiredModelChecks: { readonly selector: ModelRequirementSelector; readonly packId: string }[] = [];

  if (registrations.length > 0) {
    const manifestJson = worktree === undefined ? undefined : pkgRaw;
    const manifestRecord = isRecord(manifestJson) ? manifestJson : undefined;
    const packageName = typeof manifestRecord?.name === 'string' ? manifestRecord.name : undefined;
    const dependencies = manifestRecord === undefined ? [] : ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']
      .flatMap((key) => {
        const group = manifestRecord[key];
        return isRecord(group) ? Object.keys(group) : [];
      });
    const identity = worktree === undefined
      ? undefined
      : repoIdentity({ root: worktree, remoteUrl, ...(packageName === undefined ? {} : { packageName }) });
    let matchFiles: readonly string[] | undefined;

    for (const registration of registrations) {
      if (registration.sha256 === undefined) continue;
      const resolved = await resolvePackSourceReadOnly(registration, { cachePacksDir, worktreeRoot }).catch(() => undefined);
      if (resolved === undefined) continue;
      if (worktree !== undefined && identity !== undefined) {
        if (resolved.manifest.match?.files?.length && matchFiles === undefined) {
          matchFiles = (await tryListWorktreeFilesFast(worktree, 'cached-and-others'))
            ?? (await execGit(worktree, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']).catch(() => ''))
              .split('\0').filter(Boolean);
        }
        const matchContext = {
          cwd: worktree,
          stack,
          repoName: identity.repoName,
          dependencies,
          files: matchFiles ?? [],
          ...(identity.org === undefined ? {} : { org: identity.org }),
        };
        if (!matchesPack(resolved.manifest, matchContext)) continue;
      }
      for (const dir of resolved.manifest.repositoryModelDirs ?? []) {
        if (!repositoryModelDirs.includes(dir)) repositoryModelDirs.push(dir);
      }
      if (resolved.manifest.formalDir !== undefined && resolved.packDir !== undefined) {
        packFormalDirs.push({
          dir: resolve(resolved.packDir, resolved.manifest.formalDir),
          packId: resolved.manifest.id,
          packScope: resolved.manifest.scope,
        });
      }
      for (const req of resolved.manifest.requiredModelChecks ?? []) {
        requiredModelChecks.push({ selector: req, packId: resolved.manifest.id });
      }
    }
  }

  const catalog = discoverModelCatalog({
    worktreeRoot,
    repositoryModelDirs,
    packFormalDirs,
  });

  if (
    catalog.entries.length === 0
    && catalog.roots.length === 0
    && catalog.diagnostics.length === 0
    && requiredModelChecks.length === 0
  ) {
    return undefined;
  }

  const mappedCount = catalog.entries.filter((entry) => entry.coveredFiles.length > 0).length;
  const manualCount = catalog.entries.length - mappedCount;
  const incompleteCount = catalog.entries.filter((entry) => entry.incompleteReasons.length > 0).length;
  const missingRequired = requiredModelChecks.filter(({ selector, packId }) =>
    !catalog.entries.some((entry) =>
      entry.origin.source === selector.source
      && entry.id === selector.id
      && (selector.source !== 'pack' || entry.origin.packId === undefined || entry.origin.packId === packId)),
  );
  const catalogErrors = catalog.diagnostics.filter((diag) => diag.severity === 'error');
  const probe = await probeQuintTool({
    worktreeRoot,
    packDirs: packFormalDirs.map((pack) => pack.dir),
    env,
    ...(formalTypedExecutor === undefined ? {} : { typedExecutor: formalTypedExecutor }),
  });

  const hasRequired = requiredModelChecks.length > 0;
  const quintSummary = probe.available
    ? `quint ${probe.version ?? 'available'} (${probe.path ?? 'PATH'}, backend not exercised)`
    : 'quint missing — install with: npm install -g @informalsystems/quint';
  const countParts = [
    `${mappedCount} mapped`,
    ...(manualCount > 0 ? [`${manualCount} manual`] : []),
    ...(hasRequired ? [`${requiredModelChecks.length} required`] : []),
    ...(incompleteCount > 0 ? [`${incompleteCount} incomplete`] : []),
  ];
  const issueParts: string[] = [];
  if (missingRequired.length > 0) {
    issueParts.push(`missing required selectors: ${missingRequired.map(({ selector }) => `${selector.source}:${selector.id}`).join(', ')}`);
  }
  if (catalogErrors.length > 0) {
    issueParts.push(`${catalogErrors.length} catalog error${catalogErrors.length === 1 ? '' : 's'}`);
  }
  if (probe.skippedLocal.length > 0) {
    issueParts.push(`skipped unapproved local quint binary`);
  }

  const isError = hasRequired && (!probe.available || missingRequired.length > 0 || catalogErrors.length > 0);
  const isWarn = !isError && (!probe.available || incompleteCount > 0 || catalogErrors.length > 0 || probe.skippedLocal.length > 0);
  const status: DoctorCheck['status'] = isError ? 'error' : isWarn ? 'warn' : 'ok';
  const message = [
    `${countParts.join(', ')} · ${quintSummary}`,
    ...issueParts,
  ].join('; ');

  return {
    id: 'models',
    status,
    message,
    details: {
      mapped: mappedCount,
      manual: manualCount,
      required: requiredModelChecks.length,
      incomplete: incompleteCount,
      missingRequired: missingRequired.map(({ selector }) => `${selector.source}:${selector.id}`),
      diagnostics: catalog.diagnostics,
      quint: probe,
    },
  };
}

export function formatDoctorReportText(report: DoctorReport): string {
  return [
    `Svega doctor ${report.status.toUpperCase()} (${report.worktreeRoot})`,
    ...report.checks.map(({ id, status, message }) => `  ${status.toUpperCase()} ${id} — ${message}`),
  ].join('\n');
}
