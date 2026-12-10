import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { TrustRecord, TrustStatus, TrustStore } from '../types.js';

export function defaultTrustStorePath(homeDir?: string, env: NodeJS.ProcessEnv = process.env): string {
  const xdgConfigHome = env.XDG_CONFIG_HOME;
  return homeDir === undefined && xdgConfigHome
    ? join(xdgConfigHome, 'svega', 'trust.json')
    : join(homeDir ?? homedir(), '.config', 'svega', 'trust.json');
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isRecord(value)) {
    const entries = Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

export function computeConfigHash(contentOrObject: string | object): string {
  let contents: string;
  if (typeof contentOrObject === 'string') {
    contents = contentOrObject;
  } else {
    const json = JSON.stringify(contentOrObject);
    if (json === undefined) throw new TypeError('Config must be JSON-serializable.');
    const value: unknown = JSON.parse(json);
    contents = canonicalJson(value);
  }
  return createHash('sha256').update(contents).digest('hex');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isConfigHash(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function validateTrustRecord(key: string, value: unknown): TrustRecord {
  if (!isRecord(value)) throw new Error(`Invalid trust record for ${key}.`);
  const { repoRoot, configHash, approvedAt } = value;
  if (repoRoot !== key || !isConfigHash(configHash) || typeof approvedAt !== 'string') {
    throw new Error(`Invalid trust record for ${key}.`);
  }
  return { repoRoot, configHash, approvedAt };
}

function validateTrustStore(value: unknown): TrustStore {
  if (!isRecord(value) || value.version !== 1) throw new Error('Trust store version must be 1.');
  const { repos, trustedSources } = value;
  if (!isRecord(repos)) throw new Error('Trust store repos must be an object.');
  if (!Array.isArray(trustedSources) || !trustedSources.every((source): source is string => typeof source === 'string')) {
    throw new Error('Trust store trustedSources must be an array of strings.');
  }
  return {
    version: 1,
    repos: Object.fromEntries(Object.entries(repos).map(([key, record]) => [key, validateTrustRecord(key, record)])),
    trustedSources: [...trustedSources],
  };
}

export async function loadTrustStore(path = defaultTrustStorePath()): Promise<TrustStore> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return { version: 1, repos: {}, trustedSources: [] };
    }
    if (error instanceof SyntaxError) throw new Error(`${path} contains invalid JSON: ${error.message}`, { cause: error });
    throw error;
  }
  return validateTrustStore(raw);
}

export async function saveTrustStore(store: TrustStore, path = defaultTrustStorePath()): Promise<string> {
  const contents = JSON.stringify(validateTrustStore(store), null, 2) + '\n';
  const directory = dirname(path);
  await mkdir(directory, { recursive: true });
  const scratch = await mkdtemp(join(directory, '.svega-'));
  try {
    const temporary = join(scratch, 'trust.json');
    await writeFile(temporary, contents, { mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  return path;
}

export function evaluateRepoTrust(options: {
  readonly repoRoot: string;
  readonly configHash: string;
  readonly hasExecutableConfig: boolean;
  readonly store: TrustStore;
  readonly fallbackRepoRoots?: readonly string[];
}): { readonly status: TrustStatus; readonly currentHash: string; readonly approvedHash?: string } {
  const { configHash: currentHash, hasExecutableConfig, store, fallbackRepoRoots = [] } = options;
  if (!hasExecutableConfig) return { status: 'not-needed', currentHash };
  const record = [options.repoRoot, ...fallbackRepoRoots]
    .map((candidate) => resolve(candidate))
    .map((key) => (Object.hasOwn(store.repos, key) ? store.repos[key] : undefined))
    .find((entry) => entry !== undefined);
  if (record === undefined) return { status: 'untrusted', currentHash };
  const approvedHash = record.configHash;
  return { status: approvedHash === currentHash ? 'trusted' : 'changed', currentHash, approvedHash };
}

export function approveRepoTrust(
  store: TrustStore,
  repoRoot: string,
  configHash: string,
  approvedAt = new Date().toISOString(),
): TrustStore {
  if (!isConfigHash(configHash)) throw new Error('Config hash must be a lowercase SHA-256 digest.');
  const root = resolve(repoRoot);
  return { ...store, repos: { ...store.repos, [root]: { repoRoot: root, configHash, approvedAt } } };
}

export function revokeRepoTrust(store: TrustStore, repoRoot: string): TrustStore {
  const root = resolve(repoRoot);
  if (!Object.hasOwn(store.repos, root)) return store;
  const repos = { ...store.repos };
  delete repos[root];
  return { ...store, repos };
}

export function isTrustedSource(source: string, store: TrustStore): boolean {
  return store.trustedSources.some((pattern) =>
    pattern === source || (pattern.endsWith('*') && source.startsWith(pattern.slice(0, -1))));
}

export function addTrustedSource(store: TrustStore, source: string): TrustStore {
  if (store.trustedSources.includes(source)) return store;
  return { ...store, trustedSources: [...store.trustedSources, source] };
}

export function removeTrustedSource(store: TrustStore, source: string): TrustStore {
  return { ...store, trustedSources: store.trustedSources.filter((entry) => entry !== source) };
}
