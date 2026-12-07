import { statSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectHarnessStatuses } from '../adapters/harness-installer.js';
import { detectOrchestrators } from '../adapters/orchestrators.js';
import type { PstackMode } from '../types.js';
import { readJsonIfExists, resolveCachePaths } from './cache.js';
import { defaultSvegaConfigDir, loadSvegaConfig, resolvePstackConfig } from './config.js';
import { execGit, gitWorktreeRoot } from './git.js';
import { listStaleLocks } from './lock.js';
import { loadPackRegistry, resolvePackSource } from './pack-sources.js';
import { matchesPack } from './policy-pack.js';
import { loadProjectScopeConfig, matchWorkspaceScope, readRepoOverlayConfig, repoIdentity } from './project-config.js';
import { loadBaseline } from './ratchet.js';
import { SETUP_NEXT_STEP } from './readiness.js';
import { discoverSkillEcosystem } from './skill-ecosystem.js';
import { computeWorktreeId, detectStack } from './stack-detector.js';
import { computeConfigHash, evaluateRepoTrust, loadTrustStore } from './trust.js';

export interface DoctorCheck {
  readonly id: 'baseline' | 'harnesses' | 'orchestrators' | 'locks' | 'trust' | 'pstack' | 'packs';
  readonly status: 'ok' | 'warn' | 'error';
  readonly message: string;
  readonly details?: unknown;
}

export interface DoctorReport {
  readonly worktreeRoot: string;
  readonly status: DoctorCheck['status'];
  readonly checks: readonly DoctorCheck[];
}

export interface DoctorOptions {
  readonly cwd?: string;
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly svegaRoot?: string;
  readonly svegaBin?: string;
  readonly pstackMode?: PstackMode;
}

export async function readRepoConfigText(root: string): Promise<string | undefined> {
  try {
    return await readFile(join(root, '.svega.json'), 'utf8');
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

export async function prospectivePath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    return resolve(await prospectivePath(dirname(path)), relative(dirname(path), path));
  }
}

export async function assertOutsideWorktree(root: string, ...paths: readonly string[]): Promise<void> {
  if (paths.length === 0) return;
  const registered = await execGit(root, ['worktree', 'list', '--porcelain', '-z']).catch(() => '');
  const worktrees = new Set([root, ...registered.split('\0').filter((row) => row.startsWith('worktree '))
    .map((row) => row.slice('worktree '.length))]);
  const roots = await Promise.all([...worktrees].map((path) => prospectivePath(resolve(path))));
  for (const path of paths) {
    const resolvedPath = await prospectivePath(resolve(path));
    if (roots.some((worktree) => {
      const rel = relative(worktree, resolvedPath);
      return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
    })) throw new Error(`Svega state must be outside the target repository worktrees: ${path}`);
  }
}

export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const env = environmentForHome(options.homeDir, options.env ?? process.env);
  const homeDir = options.homeDir ?? env.HOME ?? homedir();
  const svegaRoot = options.svegaRoot ?? fileURLToPath(new URL('../../', import.meta.url));
  const configDir = defaultSvegaConfigDir(options.homeDir ?? (env.XDG_CONFIG_HOME ? undefined : homeDir), env);
  const worktree = await gitWorktreeRoot(cwd).then((root) => realpath(root)).catch(() => undefined);
  const worktreeRoot = worktree ?? await realpath(cwd);
  const overlay = worktree === undefined ? undefined : await readRepoOverlayConfig(worktree).catch(() => undefined);
  const [projectConfig, remoteUrl] = await Promise.all([
    loadProjectScopeConfig(join(configDir, 'projects.json')).catch(() => undefined),
    worktree === undefined ? '' : execGit(worktree, ['config', '--get', 'remote.origin.url']).then((url) => url.trim()).catch(() => ''),
  ]);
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
  const checks = await Promise.all([
    check('baseline', async () => {
      if (worktree === undefined) return { status: 'warn', message: 'Run inside a Git worktree to check baseline readiness.' };
      const sha = await execGit(worktree, ['rev-parse', '--verify', 'HEAD^{commit}']).then((value) => value.trim()).catch(() => undefined);
      if (sha === undefined) return { status: 'warn', message: 'Create an initial Git commit to establish a baseline.' };
      const path = join(cache.baselineDir, `${sha}.json`);
      const baseline = await loadBaseline(path);
      return baseline === undefined
        ? { status: 'warn', message: 'No baseline for HEAD. Run svega baseline --update.', details: { path } }
        : { status: 'ok', message: `${baseline.fingerprints.length} baseline fingerprints`, details: { path } };
    }),
    check('harnesses', async () => {
      const details = inspectHarnessStatuses({ homeDir, env, svegaRoot, ...(options.svegaBin && { svegaBin: options.svegaBin }) });
      const detected = details.filter((status) => status.detected);
      const ready = detected.filter(({ hookInstalled, skillPaths }) => hookInstalled && skillPaths.length > 0
        && skillPaths.every((path) => statSync(join(path, 'SKILL.md'), { throwIfNoEntry: false })?.isFile()));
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
      const [store, raw] = await Promise.all([loadTrustStore(join(configDir, 'trust.json')), readRepoConfigText(worktreeRoot)]);
      const details = evaluateRepoTrust({
        repoRoot: worktreeRoot, configHash: computeConfigHash(raw ?? ''), hasExecutableConfig: raw !== undefined, store,
      });
      return { status: details.status === 'untrusted' || details.status === 'changed' ? 'warn' : 'ok', message: details.status, details };
    }),
    check('pstack', async () => {
      const skills = discoverSkillEcosystem({ homeDir, env, svegaRoot });
      const global = await loadSvegaConfig(join(configDir, 'config.json'));
      const overlay = worktree === undefined ? undefined : await readRepoOverlayConfig(worktree);
      const details = resolvePstackConfig({
        detected: skills.hasPstack, env,
        ...(global.source === 'file' && { globalMode: global.config.pstack.mode }),
        ...(options.pstackMode !== undefined && { cliMode: options.pstackMode }),
        ...(overlay?.pstack !== undefined && { repoEnabled: overlay.pstack.enabled }),
        ...(skills.pstackSkillPath !== undefined && { skillPath: skills.pstackSkillPath }),
        ...(skills.pstackAdapterPath !== undefined && { adapterPath: skills.pstackAdapterPath }),
      });
      return {
        status: details.enabled && !details.detected ? 'warn' : 'ok',
        message: `${details.mode}, ${details.enabled ? 'enabled' : 'disabled'}, ${details.detected ? 'detected' : 'undetected'}`, details,
      };
    }),
    check('packs', async () => {
      const registrations = await loadPackRegistry(join(configDir, 'packs.json'));
      const hasOverlayCapabilities = Boolean(
        overlay?.checks?.length || Object.keys(overlay?.tests ?? {}).length || overlay?.packs?.length,
      );
      if (registrations.length === 0) {
        if (worktree !== undefined && !hasOverlayCapabilities) {
          return {
            status: 'warn',
            message: `0 registered policy packs, none applies to this repository. In your agent, run: ${SETUP_NEXT_STEP}`,
            details: [],
          };
        }
        return { status: 'ok', message: `${registrations.length} registered policy packs`, details: registrations };
      }
      await assertOutsideWorktree(worktreeRoot, cache.packsDir);
      const resolvedPacks = await Promise.all(registrations.map(async (registration) => {
        try {
          if (registration.sha256 === undefined) throw new Error('Missing SHA-256 pin. Run: svega pack sync');
          const { manifest } = await resolvePackSource(registration, { cachePacksDir: cache.packsDir, worktreeRoot, env, offline: true });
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
      const isRecord = (value: unknown): value is Record<string, unknown> =>
        typeof value === 'object' && value !== null && !Array.isArray(value);
      const manifestJson = await readJsonIfExists(join(worktree, 'package.json')).catch(() => undefined);
      const manifestRecord = isRecord(manifestJson) ? manifestJson : undefined;
      const packageName = typeof manifestRecord?.name === 'string' ? manifestRecord.name : undefined;
      const dependencies = manifestRecord === undefined ? [] : ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']
        .flatMap((key) => {
          const group = manifestRecord[key];
          return isRecord(group) ? Object.keys(group) : [];
        });
      const needsFiles = resolvedPacks.some((pack) => pack.valid && pack.manifest.match?.files?.length);
      const matchFiles = needsFiles
        ? (await execGit(worktree, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']).catch(() => '')).split('\0').filter(Boolean)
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
          message: `${registrations.length} registered policy packs, none applies to this repository. In your agent, run: ${SETUP_NEXT_STEP}`,
          details,
        };
      }
      return {
        status: 'ok',
        message: `${valid} of ${registrations.length} registered policy packs valid, ${applied} apply to this repository`,
        details,
      };
    }),
  ]);
  const status = checks.some((result) => result.status === 'error') ? 'error'
    : checks.some((result) => result.status === 'warn') ? 'warn' : 'ok';
  return { worktreeRoot, checks, status };
}

export function formatDoctorReportText(report: DoctorReport): string {
  return [
    `Svega doctor ${report.status.toUpperCase()} (${report.worktreeRoot})`,
    ...report.checks.map(({ id, status, message }) => `  ${status.toUpperCase()} ${id} — ${message}`),
  ].join('\n');
}
