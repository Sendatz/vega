import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { StackId } from '../types.js';
import { normalizePolicyPackCapabilities, type PolicyPackCapabilities } from './policy-pack.js';

export interface ProjectScopeConfig {
  readonly version: 1;
  readonly orgs: readonly string[];
  readonly includeDirs: readonly string[];
  readonly excludeDirs: readonly string[];
  readonly stackOverrides: Readonly<Record<string, StackId>>;
}

export type RepoOverlayConfig = PolicyPackCapabilities & {
  readonly stack?: StackId;
  readonly pstack?: { readonly enabled: boolean };
  readonly packs?: readonly string[];
};

export type WorkspaceScopeMatch =
  | { readonly managed: false }
  | {
    readonly managed: true;
    readonly matchedBy: 'repo-config' | 'org-remote' | 'include-dir';
    readonly repoName: string;
    readonly org?: string;
    readonly stack?: StackId;
  };

export function defaultProjectConfigPath(homeDir?: string, env: NodeJS.ProcessEnv = process.env): string {
  const xdgConfigHome = env.XDG_CONFIG_HOME;
  return homeDir === undefined && xdgConfigHome
    ? join(xdgConfigHome, 'svega', 'projects.json')
    : join(homeDir ?? homedir(), '.config', 'svega', 'projects.json');
}

export function createDefaultProjectScopeConfig(): ProjectScopeConfig {
  return { version: 1, orgs: [], includeDirs: [], excludeDirs: [], stackOverrides: {} };
}

const stacks: readonly StackId[] = ['node-ts', 'nextjs', 'nestjs', 'vue', 'flutter', 'mcp', 'infra', 'generic'];

function isStack(value: unknown): value is StackId {
  return stacks.some((stack) => stack === value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${field} must be an object.`);
  return value;
}

function stringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || !value.every((item): item is string => typeof item === 'string')) {
    throw new Error(`${field} must be an array of strings.`);
  }
  return [...value];
}

function validateProjectScopeConfig(value: unknown): ProjectScopeConfig {
  const { version, orgs, includeDirs, excludeDirs, stackOverrides } = record(value, 'Project scope config');
  if (version !== 1) throw new Error('Project scope config version must be 1.');
  return {
    version,
    orgs: stringArray(orgs, 'orgs'),
    includeDirs: stringArray(includeDirs, 'includeDirs'),
    excludeDirs: stringArray(excludeDirs, 'excludeDirs'),
    stackOverrides: Object.fromEntries(Object.entries(record(stackOverrides, 'stackOverrides')).map(([name, stack]) => {
      if (!isStack(stack)) throw new Error(`stackOverrides.${name} must be a supported stack.`);
      return [name, stack];
    })),
  };
}

async function readJson(path: string): Promise<unknown> {
  try {
    const value: unknown = JSON.parse(await readFile(path, 'utf8'));
    return value;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    if (error instanceof SyntaxError) throw new Error(`${path} contains invalid JSON: ${error.message}`, { cause: error });
    throw error;
  }
}

export async function loadProjectScopeConfig(path = defaultProjectConfigPath()): Promise<{
  readonly config: ProjectScopeConfig;
  readonly source: 'file' | 'default';
  readonly path: string;
}> {
  const raw = await readJson(path);
  return raw === undefined
    ? { config: createDefaultProjectScopeConfig(), source: 'default', path }
    : { config: validateProjectScopeConfig(raw), source: 'file', path };
}

export async function saveProjectScopeConfig(config: ProjectScopeConfig, path = defaultProjectConfigPath()): Promise<string> {
  const contents = JSON.stringify(validateProjectScopeConfig(config), null, 2) + '\n';
  const directory = dirname(path);
  await mkdir(directory, { recursive: true });
  const scratch = await mkdtemp(join(directory, '.svega-'));
  try {
    const temporary = join(scratch, 'projects.json');
    await writeFile(temporary, contents, { mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  return path;
}

function gitRemotePath(remote: string): string | undefined {
  if (remote.includes('://')) {
    try {
      const url = new URL(remote);
      return url.protocol === 'file:' || url.hostname === '' ? undefined : url.pathname;
    } catch {
      return undefined;
    }
  }
  if (/^[a-z]:[/\\]/i.test(remote)) return undefined;
  return /^(?:[^@/:]+@)?(?:\[[^\]]+\]|[^:/\\\s]+):(.+)$/.exec(remote)?.[1];
}

export function parseGitRemoteOrgRepo(remoteUrl: string): { readonly org: string; readonly repo: string } | undefined {
  const path = gitRemotePath(remoteUrl.trim());
  if (path === undefined) return undefined;
  const segments = path.split('/').filter(Boolean);
  const org = segments[0];
  const repo = segments.at(-1)?.replace(/\.git$/i, '');
  if (segments.length < 2 || org === undefined || !repo) return undefined;
  return { org, repo };
}

export function repoIdentity(input: {
  readonly root: string;
  readonly remoteUrl?: string;
  readonly packageName?: string;
}): { readonly org?: string; readonly repoName: string } {
  const remote = input.remoteUrl === undefined ? undefined : parseGitRemoteOrgRepo(input.remoteUrl);
  if (remote !== undefined) return { org: remote.org, repoName: remote.repo };
  const packageName = input.packageName?.trim();
  return { repoName: packageName || basename(input.root) };
}

const repoOverlayMetadata = ['stack', 'pstack', 'packs'] as const;

function hasRepoOverlayMetadata(
  value: unknown,
): value is Pick<RepoOverlayConfig, typeof repoOverlayMetadata[number]> {
  if (!isRecord(value)) return false;
  const { stack, pstack, packs } = value;
  return (stack === undefined || isStack(stack))
    && (pstack === undefined || (isRecord(pstack) && typeof pstack.enabled === 'boolean'))
    && (packs === undefined || (Array.isArray(packs) && packs.every((pack) => typeof pack === 'string')));
}

export function parseRepoOverlayConfig(raw: string, path: string): RepoOverlayConfig {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error(`${path} contains invalid JSON: ${error.message}`, { cause: error });
    throw error;
  }
  const normalized = normalizePolicyPackCapabilities(value, path, repoOverlayMetadata);
  if (!hasRepoOverlayMetadata(normalized)) throw new Error(`Invalid repository overlay at ${path}.`);
  return normalized;
}

export async function readRepoOverlayConfig(worktreeRoot: string): Promise<RepoOverlayConfig | undefined> {
  const path = join(worktreeRoot, '.svega.json');
  const value = await readJson(path);
  if (value === undefined) return undefined;
  const normalized = normalizePolicyPackCapabilities(value, path, repoOverlayMetadata);
  if (!hasRepoOverlayMetadata(normalized)) throw new Error(`Invalid repository overlay at ${path}.`);
  return normalized;
}

function canonicalPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch (error) {
    if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      return resolve(path);
    }
    throw error;
  }
}

function directoryContains(cwd: string, directory: string): boolean {
  if (!directory.trim()) return false;
  const path = relative(canonicalPath(directory), cwd);
  return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

export function matchWorkspaceScope(options: {
  readonly cwd: string;
  readonly remoteUrl?: string;
  readonly packageName?: string;
  readonly hasOverlayFile?: boolean;
  readonly config?: ProjectScopeConfig;
}): WorkspaceScopeMatch {
  const config = options.config ?? createDefaultProjectScopeConfig();
  const cwd = canonicalPath(options.cwd);
  if (config.excludeDirs.some((directory) => directoryContains(cwd, directory))) return { managed: false };
  const remote = options.remoteUrl === undefined ? undefined : parseGitRemoteOrgRepo(options.remoteUrl);
  const packageName = options.packageName?.trim();
  const repoName = packageName || remote?.repo || basename(cwd);
  const stackFor = (name: string) => {
    const stack = Object.hasOwn(config.stackOverrides, name) ? config.stackOverrides[name] : undefined;
    return stack === undefined ? {} : { stack };
  };
  if (options.hasOverlayFile) return { managed: true, matchedBy: 'repo-config', repoName, ...stackFor(repoName) };
  if (remote && config.orgs.some((org) => org.toLowerCase() === remote.org.toLowerCase())) {
    return { managed: true, matchedBy: 'org-remote', org: remote.org, repoName: remote.repo, ...stackFor(remote.repo) };
  }
  if (config.includeDirs.some((directory) => directoryContains(cwd, directory))) {
    return { managed: true, matchedBy: 'include-dir', repoName, ...stackFor(repoName) };
  }
  return { managed: false };
}
