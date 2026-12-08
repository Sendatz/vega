import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { CustomResolverConfig, PstackMode, PstackState, SvegaGlobalConfig } from '../types.js';
import { isValidSemver } from './policy-pack.js';

export function defaultSvegaConfigDir(homeDir?: string, env: NodeJS.ProcessEnv = process.env): string {
  const xdgConfigHome = env.XDG_CONFIG_HOME;
  return homeDir === undefined && xdgConfigHome
    ? join(xdgConfigHome, 'svega')
    : join(homeDir ?? homedir(), '.config', 'svega');
}

export function defaultSvegaConfigPath(homeDir?: string, env?: NodeJS.ProcessEnv): string {
  return join(defaultSvegaConfigDir(homeDir, env), 'config.json');
}

export function createDefaultSvegaConfig(): SvegaGlobalConfig {
  return { version: 1, pstack: { mode: 'auto' }, policyPreset: 'standard', packResolvers: [] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateResolver(value: unknown, index: number): CustomResolverConfig {
  const field = `packResolvers[${index}]`;
  if (!isRecord(value)) throw new Error(`${field} must be an object.`);
  const { scheme, command, description } = value;
  if (typeof scheme !== 'string' || !scheme.trim()) throw new Error(`${field}.scheme must be a non-empty string.`);
  if (!Array.isArray(command) || typeof command[0] !== 'string' || !command[0].trim()
    || !command.every((part): part is string => typeof part === 'string')) {
    throw new Error(`${field}.command must be an array starting with an executable name.`);
  }
  if (description !== undefined && typeof description !== 'string') {
    throw new Error(`${field}.description must be a string.`);
  }
  return { scheme, command: [...command], ...(description === undefined ? {} : { description }) };
}

export function validateSvegaConfig(value: unknown): SvegaGlobalConfig {
  if (!isRecord(value)) throw new Error('Global config must be an object.');
  const { version, pstack, policyPreset, packResolvers, lastInitVersion } = value;
  if (version !== 1) throw new Error('Global config version must be 1.');
  const mode = isRecord(pstack) ? pstack.mode : undefined;
  if (mode !== 'auto' && mode !== 'on' && mode !== 'off') throw new Error('pstack.mode must be auto, on, or off.');
  if (policyPreset !== 'strict' && policyPreset !== 'standard' && policyPreset !== 'off') {
    throw new Error('policyPreset must be strict, standard, or off.');
  }
  if (!Array.isArray(packResolvers)) throw new Error('packResolvers must be an array.');
  if (lastInitVersion !== undefined && (typeof lastInitVersion !== 'string' || !isValidSemver(lastInitVersion))) {
    throw new Error('lastInitVersion must be a valid semver string.');
  }
  return {
    version,
    pstack: { mode },
    policyPreset,
    packResolvers: Array.from(packResolvers, validateResolver),
    ...(lastInitVersion === undefined ? {} : { lastInitVersion }),
  };
}

export async function loadSvegaConfig(path = defaultSvegaConfigPath()): Promise<{
  readonly config: SvegaGlobalConfig;
  readonly source: 'file' | 'default';
  readonly path: string;
}> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return { config: createDefaultSvegaConfig(), source: 'default', path };
    }
    if (error instanceof SyntaxError) throw new Error(`${path} contains invalid JSON: ${error.message}`, { cause: error });
    throw error;
  }
  return { config: validateSvegaConfig(raw), source: 'file', path };
}

export async function saveSvegaConfig(config: SvegaGlobalConfig, path = defaultSvegaConfigPath()): Promise<string> {
  const contents = JSON.stringify(validateSvegaConfig(config), null, 2) + '\n';
  const directory = dirname(path);
  await mkdir(directory, { recursive: true });
  const scratch = await mkdtemp(join(directory, '.svega-'));
  try {
    const temporary = join(scratch, 'config.json');
    await writeFile(temporary, contents, { mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  return path;
}

interface PstackOptions {
  readonly detected: boolean;
  readonly skillPath?: string;
  readonly adapterPath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly cliMode?: PstackMode;
  readonly repoEnabled?: boolean;
  readonly globalMode?: PstackMode;
}

function parsePstackMode(value: string | undefined): PstackMode | undefined {
  switch (value?.trim().toLowerCase()) {
    case '0':
    case 'false':
    case 'off':
      return 'off';
    case '1':
    case 'true':
    case 'on':
      return 'on';
    case 'auto':
      return 'auto';
    default:
      return undefined;
  }
}

function selectPstackMode(options: PstackOptions): Pick<PstackState, 'mode' | 'source'> {
  const envMode = parsePstackMode((options.env ?? process.env).SVEGA_PSTACK);
  if (envMode !== undefined) return { mode: envMode, source: 'env' };
  if (options.cliMode !== undefined) return { mode: options.cliMode, source: 'cli' };
  if (options.repoEnabled !== undefined) return { mode: options.repoEnabled ? 'on' : 'off', source: 'repo' };
  if (options.globalMode !== undefined) return { mode: options.globalMode, source: 'global' };
  return { mode: 'auto', source: 'default' };
}

export function resolvePstackConfig(options: PstackOptions): PstackState {
  const { detected, skillPath, adapterPath } = options;
  const selected = selectPstackMode(options);
  return {
    ...selected,
    detected,
    enabled: selected.mode === 'on' || (selected.mode === 'auto' && detected),
    ...(skillPath === undefined ? {} : { skillPath }),
    ...(adapterPath === undefined ? {} : { adapterPath }),
  };
}
