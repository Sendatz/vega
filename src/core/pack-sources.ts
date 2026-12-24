import { execFile } from 'node:child_process';
import { createHash, type Hash } from 'node:crypto';
import { constants, createWriteStream, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { chmod, link, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { CustomResolverConfig, PackRegistration, PolicyPackManifest } from '../types.js';
import { resolveCommandLaunch, resolveExecutable } from './agent-router.js';
import { writeTextAtomic } from './cache.js';
import { execGit, isUnsafeWindowsEntry, isUnsafeWindowsFilename, readWindowsTrackedModes } from './git.js';
import { inspectFormalDirectoryAssets } from './model-catalog.js';
import { resolvePackPath, validatePolicyPack } from './policy-pack.js';
import { ambientEnv, pathCandidates, withoutReceiptSigningKeys } from './signing-env.js';
import { computeConfigHash } from './trust.js';

const manifestFile = 'svega-pack.json';
const exec = promisify(execFile);
const tarOptions = { env: { ...withoutReceiptSigningKeys(process.env), TAR_OPTIONS: undefined }, maxBuffer: 16 * 1024 * 1024 };

export type ParsedPackSource =
  | { readonly kind: 'in-repo'; readonly path: string }
  | { readonly kind: 'file'; readonly path: string }
  | { readonly kind: 'git'; readonly uri: string; readonly ref?: string; readonly path?: string }
  | { readonly kind: 'npm'; readonly spec: string }
  | { readonly kind: 'https'; readonly uri: string }
  | { readonly kind: 's3'; readonly uri: string }
  | { readonly kind: 'gs'; readonly uri: string }
  | { readonly kind: 'custom'; readonly scheme: string; readonly uri: string };

function parseGitSource(raw: string): Extract<ParsedPackSource, { kind: 'git' }> {
  const url = new URL(raw.slice(4));
  if (!url.hostname) throw new Error('Git pack source must have a host');
  const params = new URLSearchParams(url.hash.slice(1));
  const ref = params.get('ref');
  const path = params.get('path');
  if (ref !== null && (!ref || ref.startsWith('-') || /[\x00-\x20]/.test(ref))) throw new Error('Invalid git pack ref');
  if (path !== null && (!path || posix.isAbsolute(path) || /[\\\0]/.test(path) || path.split('/').includes('..'))) {
    throw new Error('Git pack path must stay inside the clone');
  }
  url.hash = '';
  return { kind: 'git', uri: url.href, ...(ref === null ? {} : { ref }), ...(path === null ? {} : { path }) };
}

function parseFileUrlPath(raw: string): string {
  const url = new URL(raw);
  if (process.platform === 'win32' && !url.hostname && !/%2f|%5c/i.test(url.pathname)) {
    const path = decodeURIComponent(url.pathname);
    if (/^\/(?![a-z]:)[^/]/i.test(path)) return posix.resolve(path);
  }
  return resolve(fileURLToPath(url));
}

export function parsePackSource(raw: string, baseDir = process.cwd()): ParsedPackSource {
  if (!raw.trim() || raw.includes('\0')) throw new Error('Pack source must be non-empty');
  if (isAbsolute(raw)) return { kind: 'file', path: resolve(raw) };
  if (raw.startsWith('file://')) return { kind: 'file', path: parseFileUrlPath(raw) };
  if (raw.startsWith('file:')) {
    const path = raw.slice(5);
    if (!path) throw new Error('File pack source must have a path');
    return { kind: 'file', path: resolve(baseDir, path) };
  }
  if (/^git\+(?:https|ssh):\/\//.test(raw)) return parseGitSource(raw);
  if (raw.startsWith('npm:')) {
    const spec = raw.slice(4);
    if (!/^(?:@[\w-][\w.-]*\/)?[\w-][\w.-]*(?:@[\w~^*][\w.~^*+-]*)?$/u.test(spec) || spec.startsWith('-')) {
      throw new Error('Invalid npm pack specifier');
    }
    return { kind: 'npm', spec };
  }
  const remote = /^(https|s3|gs):\/\//.exec(raw)?.[1];
  if (remote === 'https' || remote === 's3' || remote === 'gs') {
    if (!new URL(raw).hostname) throw new Error('Pack source must have a host');
    return { kind: remote, uri: raw };
  }
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(raw)?.[1];
  if (scheme) return { kind: 'custom', scheme: scheme.toLowerCase(), uri: raw };
  return { kind: 'in-repo', path: resolve(baseDir, raw) };
}

export function expandEnvHeaders(
  headers: Readonly<Record<string, string>> = {},
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).map(([name, value]) => {
    const variable = /^env:([A-Za-z_]\w*)$/.exec(value)?.[1];
    if (!variable) return [name, value];
    const expanded = Object.hasOwn(env, variable) ? env[variable] : undefined;
    if (expanded === undefined) throw new Error(`Missing environment variable ${variable} for pack header ${name}`);
    return [name, expanded];
  }));
}

export function defaultPackRegistryPath(homeDir = homedir(), env: NodeJS.ProcessEnv = process.env): string {
  return join(env.XDG_CONFIG_HOME || join(homeDir, '.config'), 'svega', 'packs.json');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasErrorCode(error: unknown, code: string): boolean {
  return isRecord(error) && error.code === code;
}

function isRegistration(value: unknown): value is PackRegistration {
  return isRecord(value) && typeof value.id === 'string' && Boolean(value.id.trim())
    && typeof value.source === 'string' && Boolean(value.source.trim())
    && typeof value.addedAt === 'string'
    && (!('scope' in value) || value.scope === 'personal' || value.scope === 'org'
      || value.scope === 'team' || value.scope === 'product' || value.scope === 'project')
    && (!('sha256' in value) || (typeof value.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(value.sha256)))
    && (!('headers' in value) || (isRecord(value.headers) && Object.values(value.headers).every((header) => typeof header === 'string')))
    && (!('lastSyncedAt' in value) || typeof value.lastSyncedAt === 'string');
}

export async function loadPackRegistry(path = defaultPackRegistryPath()): Promise<readonly PackRegistration[]> {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) return [];
    throw error;
  }
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.packs)) throw new Error('Invalid pack registry');
  if (!raw.packs.every(isRegistration)) throw new Error('Invalid pack registration in registry');
  return raw.packs;
}

async function atomicWrite(path: string, content: string): Promise<void> {
  await writeTextAtomic(path, content, 0o700);
}

export async function savePackRegistry(
  registrations: readonly PackRegistration[],
  path = defaultPackRegistryPath(),
): Promise<void> {
  if (!registrations.every(isRegistration)) throw new Error('Invalid pack registration in registry');
  await atomicWrite(path, JSON.stringify({ version: 1, packs: registrations }, null, 2) + '\n');
}

async function openRegularFile(path: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error(`Unsupported pack entry: ${path}`);
    return { handle, executable: stat.mode & 0o111, size: stat.size };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function computeFileSha256(file: string): Promise<string> {
  const { handle, size } = await openRegularFile(file);
  try {
    if (size <= 262_144) {
      return createHash('sha256').update(await handle.readFile()).digest('hex');
    }
    const hash = createHash('sha256');
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      if (Buffer.isBuffer(chunk)) hash.update(chunk);
    }
    return hash.digest('hex');
  } finally {
    await handle.close();
  }
}

async function readRegularFile(path: string): Promise<{ bytes: Buffer; executable: number }> {
  const { handle, executable } = await openRegularFile(path);
  try {
    return { bytes: await handle.readFile(), executable };
  } finally {
    await handle.close();
  }
}

type ArtifactContent =
  | { readonly gzip: true; readonly sha256: string; readonly executable: number }
  | { readonly gzip: false; readonly sha256: string; readonly executable: number; readonly bytes: Buffer };

async function readArtifactContent(path: string): Promise<ArtifactContent> {
  const { handle, executable, size } = await openRegularFile(path);
  try {
    if (size <= 262_144) {
      const bytes = await handle.readFile();
      const gzip = bytes.length >= 2 && isGzip(bytes);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      return gzip
        ? { gzip: true, sha256, executable }
        : { gzip: false, sha256, executable, bytes };
    }
    const prefix = Buffer.alloc(2);
    await handle.read(prefix, 0, prefix.length, 0);
    const gzip = isGzip(prefix);
    const hash = createHash('sha256');
    const chunks: Buffer[] = [];
    for await (const chunk of handle.createReadStream({ autoClose: false, start: 0 })) {
      if (Buffer.isBuffer(chunk)) {
        hash.update(chunk);
        if (!gzip) chunks.push(chunk);
      }
    }
    const sha256 = hash.digest('hex');
    return gzip
      ? { gzip: true, sha256, executable }
      : { gzip: false, sha256, executable, bytes: Buffer.concat(chunks) };
  } finally {
    await handle.close();
  }
}

async function readVerifiedArtifact(
  path: string,
  registration: PackRegistration,
  indexedSha256?: string,
): Promise<ArtifactContent> {
  const artifact = await readArtifactContent(path);
  if (indexedSha256 !== undefined && artifact.sha256 !== indexedSha256) throw new Error('Cached pack SHA-256 mismatch');
  verifyPin(registration, artifact.sha256);
  return artifact;
}

function hashFileBytes(hash: Hash, name: string, executable: number, bytes: Buffer): void {
  hash.update(JSON.stringify(['file', name, executable, bytes.length]) + '\n').update(bytes);
}

function singleFileSnapshotSha256(bytes: Buffer, executable: number): string {
  const hash = createHash('sha256');
  hashFileBytes(hash, manifestFile, executable, bytes);
  return hash.digest('hex');
}

async function hashDirectory(hash: Hash, dir: string, prefix = '', destination?: string): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  for (const entry of entries) {
    const path = join(dir, entry.name);
    const name = prefix + entry.name;
    const target = destination === undefined ? undefined : join(destination, entry.name);
    if (entry.isDirectory()) {
      hash.update(JSON.stringify(['directory', name]) + '\n');
      if (target !== undefined) await mkdir(target, { mode: 0o700 });
      await hashDirectory(hash, path, name + '/', target);
    } else if (entry.isFile()) {
      const { bytes, executable } = await readRegularFile(path);
      hashFileBytes(hash, name, executable, bytes);
      if (target !== undefined) {
        await writeFile(target, bytes, { flag: 'wx', mode: 0o600 });
        if (executable) await chmod(target, 0o600 | executable);
      }
    } else {
      throw new Error(`Unsupported pack entry: ${path}`);
    }
  }
}

async function captureDirectory(dir: string, destination?: string): Promise<string> {
  if (!(await lstat(dir)).isDirectory()) throw new Error(`Pack path must be a directory: ${dir}`);
  if (destination !== undefined) await mkdir(destination, { mode: 0o700 });
  const hash = createHash('sha256');
  await hashDirectory(hash, dir, '', destination);
  return hash.digest('hex');
}

export async function computeDirectorySha256(dir: string): Promise<string> {
  return captureDirectory(dir);
}

async function readPackManifest(dir: string): Promise<PolicyPackManifest> {
  const { bytes } = await readRegularFile(join(dir, manifestFile));
  return validatePolicyPack(JSON.parse(bytes.toString('utf8')));
}

function isInside(root: string, path: string): boolean {
  const fromRoot = relative(root, path);
  return !isAbsolute(fromRoot) && fromRoot !== '..' && !fromRoot.startsWith('..' + sep);
}

export function resolvePolicyAsset(base: string, value: string): string {
  const root = realpathSync(base);
  const path = realpathSync(resolve(root, value));
  if (!isInside(root, path)) throw new Error(`Policy asset must be inside its policy directory: ${value}`);
  return path;
}

function inspectFormalDirAsset(manifest: PolicyPackManifest, base: string, source: string, manifestOnly = false): void {
  const formalDir = manifest.formalDir;
  if (formalDir === undefined) return;
  try {
    if (manifestOnly) {
      throw new Error('A standalone manifest cannot include assets. Validate the pack directory or archive.');
    }
    const resolvedBase = realpathSync(base);
    const expanded = resolvePackPath(formalDir, resolvedBase);
    const target = resolve(resolvedBase, expanded);
    if (!isInside(resolvedBase, target)) {
      throw new Error('Expected a path inside the policy directory');
    }
    inspectFormalDirectoryAssets(resolvedBase, relative(resolvedBase, target));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Policy pack ${manifest.id} formalDir ${JSON.stringify(formalDir)} (base ${base}, source ${source}): ${reason}`);
  }
}

export function inspectPackAssets(manifest: PolicyPackManifest, base: string, source: string, manifestOnly = false): void {
  const config = manifest.verify?.config;
  const assets = [
    ['contract.openApiSpec', manifest.contract?.openApiSpec],
    ['verify.config', config !== undefined && !isAbsolute(config) ? config : undefined],
  ] as const;
  for (const [field, value] of assets) {
    if (value === undefined) continue;
    try {
      if (manifestOnly) throw new Error('A standalone manifest cannot include assets. Validate the pack directory or archive.');
      const path = resolve(base, resolvePackPath(value, base));
      if (!isInside(base, path)) throw new Error('Expected a path inside the policy directory');
      if (!statSync(resolvePolicyAsset(base, path)).isFile()) throw new Error('Expected a regular file');
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Policy pack ${manifest.id} ${field} ${JSON.stringify(value)} (base ${base}, source ${source}): ${reason}`);
    }
  }
  inspectFormalDirAsset(manifest, base, source, manifestOnly);
}

async function resolveProspectivePath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    const parent = dirname(path);
    if (!hasErrorCode(error, 'ENOENT') || parent === path) throw error;
    return join(await resolveProspectivePath(parent), basename(path));
  }
}

async function acquireBundleLock(path: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      await mkdir(path, { mode: 0o700 });
      return;
    } catch (error) {
      if (!hasErrorCode(error, 'EEXIST')) throw error;
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for bundle lock: ${path}`);
      await setTimeout(25);
    }
  }
}

async function publishBundle(output: string, stage: string): Promise<void> {
  const lock = output + '.lock';
  const backup = join(stage, 'previous');
  await acquireBundleLock(lock);
  try {
    let hasBackup = true;
    try {
      await link(output, backup);
    } catch (error) {
      if (!hasErrorCode(error, 'ENOENT')) throw error;
      hasBackup = false;
    }
    await rename(join(stage, 'bundle'), output);
    try {
      await rename(join(stage, 'checksum'), output + '.sha256');
    } catch (error) {
      if (hasBackup) await rename(backup, output);
      else await rm(output, { force: true });
      throw error;
    }
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

export async function bundlePolicyPack(
  packDir: string,
  outTgzPath: string,
): Promise<{ readonly tgzPath: string; readonly checksumPath: string; readonly sha256: string }> {
  const output = resolve(outTgzPath);
  const parent = dirname(output);
  const source = await realpath(packDir);
  if (isInside(source, await resolveProspectivePath(parent))) throw new Error('Bundle output must be outside the policy pack directory');
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(parent, '.bundle-'));
  try {
    const pack = join(stage, 'pack');
    const tarball = join(stage, 'bundle');
    await captureDirectory(source, pack);
    await readPackManifest(pack);
    if (!(await tryPackSimpleTarGzInProcess(pack, tarball))) {
      await exec('tar', ['-czf', tarball, '-C', pack, '.'], tarOptions);
    }
    const sha256 = await computeFileSha256(tarball);
    await writeFile(join(stage, 'checksum'), sha256 + '\n', { mode: 0o600 });
    await publishBundle(output, stage);
    return { tgzPath: output, checksumPath: output + '.sha256', sha256 };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export interface ResolvePackSourceOptions {
  readonly cachePacksDir: string;
  readonly customResolvers?: readonly CustomResolverConfig[];
  readonly env?: NodeJS.ProcessEnv;
  readonly offline?: boolean;
  readonly forceRefresh?: boolean;
  readonly ttlSeconds?: number;
  readonly nowMs?: number;
  readonly worktreeRoot?: string;
  readonly executor?: PackSourceExecutor;
  readonly inspectAssets?: boolean;
}

export type PackSourceExecutor = (
  command: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
) => Promise<{ readonly stdout?: string | Buffer } | void>;

export interface ResolvedPackSource {
  readonly packDir: string;
  readonly manifest: PolicyPackManifest;
  readonly sha256: string;
  readonly cached: boolean;
  readonly fromCache?: boolean;
}

function verifyPin(registration: PackRegistration, actual: string): void {
  const expected = registration.sha256?.toLowerCase();
  if (expected !== undefined && expected !== actual) {
    throw new Error(
      `SHA-256 mismatch for pack ${registration.id}: expected ${expected}, got ${actual}. The pack changed after it was pinned. Review the diff, then run: svega pack sync --update-all-checksums`,
    );
  }
}

async function followTrackedLink(root: string, path: string): Promise<string> {
  if (process.platform !== 'win32' || !(await lstat(path)).isFile()) return path;
  const relPath = relative(root, path);
  const modes = readWindowsTrackedModes(root);
  const linked = modes === undefined
    ? (await execGit(root, ['ls-files', '--stage', '--', relPath]).catch(() => '')).startsWith('120000 ')
    : modes.get(relPath.replaceAll('\\', '/')) === 0o120000;
  return linked ? realpath(resolve(dirname(path), await readFile(path, 'utf8'))) : path;
}

async function localPackPath(source: LocalPackSource, root: string): Promise<string> {
  if (source.kind === 'file') return realpath(source.path);
  if (!isInside(root, source.path)) throw new Error('In-repo pack source must stay inside the worktree');
  const realRoot = await realpath(root);
  const path = await followTrackedLink(realRoot, await realpath(source.path));
  if (!isInside(realRoot, path)) throw new Error('In-repo pack source must stay inside the worktree');
  return path;
}

export async function readWorktreeDirectoryPack(source: string, worktreeRoot: string): Promise<Pick<ResolvedPackSource, 'packDir' | 'manifest'> | undefined> {
  const parsed = parsePackSource(source, worktreeRoot);
  if (parsed.kind !== 'in-repo') return undefined;
  const packDir = await localPackPath(parsed, worktreeRoot);
  return (await lstat(packDir)).isDirectory() ? { packDir, manifest: await readPackManifest(packDir) } : undefined;
}

async function requireRealDirectory(path: string): Promise<void> {
  if (!(await lstat(path)).isDirectory()) throw new Error(`Pack cache entry must be a real directory: ${path}`);
}

async function publishSnapshot(cache: string, folder: string, sha256: string): Promise<string> {
  const parent = join(cache, 'snapshots');
  const destination = join(parent, sha256);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  await requireRealDirectory(parent);
  try {
    await rename(folder, destination);
  } catch (error) {
    const occupied = hasErrorCode(error, 'EEXIST') || hasErrorCode(error, 'ENOTEMPTY')
      || ((hasErrorCode(error, 'EPERM') || hasErrorCode(error, 'EACCES'))
        && (await lstat(destination).catch(() => undefined))?.isDirectory() === true);
    if (!occupied) throw error;
    if (await computeDirectorySha256(destination) !== sha256) throw new Error('Cached pack snapshot has changed');
  }
  return destination;
}

export async function publishLocalPackSnapshot(
  packDir: string,
  cachePacksDir: string,
): Promise<{ readonly sha256: string; readonly snapshotDir: string }> {
  const cache = await resolveProspectivePath(resolve(cachePacksDir));
  if (isInside(await realpath(packDir), cache)) throw new Error('Pack cache must be outside the policy pack directory');
  await mkdir(cache, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(cache, '.publish-'));
  try {
    const folder = join(stage, 'pack');
    const sha256 = await captureDirectory(packDir, folder);
    return { sha256, snapshotDir: await publishSnapshot(cache, folder, sha256) };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

type PackPayload = { readonly kind: 'directory' | 'artifact'; readonly path: string };
type LocalPackSource = Extract<ParsedPackSource, { kind: 'in-repo' | 'file' }>;
type RemotePackSource = Exclude<ParsedPackSource, LocalPackSource>;

interface PreparedPack {
  readonly folder: string;
  readonly manifest: PolicyPackManifest;
  readonly sha256: string;
  readonly treeSha256: string;
  readonly artifact?: string;
  readonly manifestOnly?: true;
}

async function copyRegularFile(from: string, to: string): Promise<void> {
  const { handle } = await openRegularFile(from);
  try {
    await pipeline(handle.createReadStream({ autoClose: false }), createWriteStream(to, { flags: 'wx', mode: 0o600 }));
  } finally {
    await handle.close();
  }
}

async function hasManifest(dir: string): Promise<boolean> {
  try {
    return (await lstat(join(dir, manifestFile))).isFile();
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) return false;
    throw error;
  }
}

const tarUtf8 = new TextDecoder('utf-8', { fatal: true });

const trustedSystemTarDirs = new Set(['/usr/bin', '/bin']);

function resolveFirstTarOnPath(rawPath: string | undefined): string | undefined {
  if (!rawPath) return undefined;
  for (const candidate of pathCandidates(rawPath, 'tar')) {
    const st = statSync(candidate, { throwIfNoEntry: false });
    if (process.platform === 'win32' ? st?.isFile() ?? trustedSystemTarDirs.has(dirname(candidate)) : st?.isFile() && (st.mode & 0o111) !== 0) {
      return candidate;
    }
  }
  return undefined;
}

function isSystemTarActive(): boolean {
  const firstTar = resolveFirstTarOnPath(ambientEnv().PATH ?? (process.platform === 'win32' ? ambientEnv().Path : undefined) ?? process.env.PATH);
  return firstTar !== undefined && (trustedSystemTarDirs.has(dirname(firstTar)) || /[\\/]windows[\\/]system32[\\/]tar\.exe$/i.test(firstTar));
}

function splitUstarPath(tarPath: string): { readonly name: Buffer; readonly prefix: Buffer } | undefined {
  const full = Buffer.from(tarPath, 'utf8');
  if (full.length <= 100) return { name: full, prefix: Buffer.alloc(0) };
  for (let i = 0; i < tarPath.length; i++) {
    if (tarPath[i] !== '/') continue;
    const prefix = Buffer.from(tarPath.slice(0, i), 'utf8');
    const name = Buffer.from(tarPath.slice(i + 1), 'utf8');
    if (prefix.length > 0 && prefix.length <= 155 && name.length > 0 && name.length <= 100) {
      return { name, prefix };
    }
  }
  return undefined;
}

function buildUstarHeader(
  split: { readonly name: Buffer; readonly prefix: Buffer },
  isDir: boolean,
  execBit: boolean,
  size: number,
  mtimeSec: number,
): Buffer {
  const header = Buffer.alloc(512, 0);
  split.name.copy(header, 0);
  header.write(isDir || execBit ? '0000755\0' : '0000644\0', 100, 'latin1');
  header.write('0000000\0', 108, 'latin1');
  header.write('0000000\0', 116, 'latin1');
  header.write(`${(isDir ? 0 : size).toString(8).padStart(11, '0')}\0`, 124, 'latin1');
  header.write(`${mtimeSec.toString(8).padStart(11, '0')}\0`, 136, 'latin1');
  header.fill(0x20, 148, 156);
  header[156] = isDir ? 0x35 : 0x30;
  header.write('ustar\0', 257, 'latin1');
  header.write('00', 263, 'latin1');
  header.write('root\0', 265, 'latin1');
  header.write('root\0', 297, 'latin1');
  header.write('0000000\0', 329, 'latin1');
  header.write('0000000\0', 337, 'latin1');
  split.prefix.copy(header, 345);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i] ?? 0;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  return header;
}

async function tryPackSimpleTarGzInProcess(packDir: string, tarballPath: string): Promise<boolean> {
  if (!isSystemTarActive()) return false;
  const blocks: Buffer[] = [];
  let totalBytes = 0;
  const rootStat = await lstat(packDir);
  const rootMtime = Math.min(0o77777777777, Math.max(0, Math.floor(rootStat.mtimeMs / 1000)));
  const rootSplit = splitUstarPath('./');
  if (rootSplit === undefined) return false;
  blocks.push(buildUstarHeader(rootSplit, true, true, 0, rootMtime));

  const walk = async (currentDir: string, relPrefix: string): Promise<boolean> => {
    const dirEntries = (await readdir(currentDir, { withFileTypes: true }))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of dirEntries) {
      if (entry.name.includes('\\') || /[\x00-\x1f\x7f]/.test(entry.name)) return false;
      const fullPath = join(currentDir, entry.name);
      const rel = relPrefix === '' ? entry.name : `${relPrefix}/${entry.name}`;
      const st = await lstat(fullPath);
      const mtimeSec = Math.min(0o77777777777, Math.max(0, Math.floor(st.mtimeMs / 1000)));
      if (st.isDirectory()) {
        const split = splitUstarPath(`./${rel}/`);
        if (split === undefined) return false;
        blocks.push(buildUstarHeader(split, true, true, 0, mtimeSec));
        if (!(await walk(fullPath, rel))) return false;
      } else if (st.isFile()) {
        totalBytes += st.size;
        if (totalBytes > 16 * 1024 * 1024 || st.size > 0o77777777777) return false;
        const split = splitUstarPath(`./${rel}`);
        if (split === undefined) return false;
        const data = await readFile(fullPath);
        blocks.push(buildUstarHeader(split, false, (st.mode & 0o111) !== 0, data.length, mtimeSec));
        if (data.length > 0) {
          blocks.push(data);
          const rem = data.length % 512;
          if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0));
        }
      } else {
        return false;
      }
    }
    return true;
  };

  if (!(await walk(packDir, ''))) return false;
  blocks.push(Buffer.alloc(1024, 0));
  await writeFile(tarballPath, gzipSync(Buffer.concat(blocks)), { mode: 0o600 });
  return true;
}

function readTarFieldUtf8(block: Buffer, start: number, len: number): string | undefined {
  const slice = block.subarray(start, start + len);
  const nul = slice.indexOf(0);
  const end = nul === -1 ? len : nul;
  try {
    return tarUtf8.decode(slice.subarray(0, end));
  } catch {
    return undefined;
  }
}

function parseTarOctalField(block: Buffer, start: number, len: number): number | undefined {
  if (((block[start] ?? 0) & 0x80) !== 0) return undefined;
  let raw = block.subarray(start, start + len).toString('latin1');
  raw = raw.replace(/[\0 ]+$/, '').replace(/^ +/, '');
  if (raw === '') return 0;
  if (!/^[0-7]+$/.test(raw)) return undefined;
  return Number.parseInt(raw, 8);
}

export async function tryUnpackSimpleTarGzInProcess(archivePath: string, stage: string): Promise<string | undefined> {
  if (!isSystemTarActive()) return undefined;
  const st = statSync(archivePath, { throwIfNoEntry: false });
  if (!st?.isFile() || st.size > 4 * 1024 * 1024) return undefined;
  let archive: Buffer;
  try {
    archive = gunzipSync(await readFile(archivePath), { maxOutputLength: 16 * 1024 * 1024 });
  } catch {
    return undefined;
  }
  if (archive.length === 0 || archive.length % 512 !== 0) return undefined;
  const entries: { readonly relPath: string; readonly isDir: boolean; readonly exec: boolean; readonly data: Buffer }[] = [];
  let offset = 0;
  while (offset + 512 <= archive.length) {
    const block = archive.subarray(offset, offset + 512);
    if (block.every((b) => b === 0)) break;
    const expectedSum = parseTarOctalField(block, 148, 8);
    if (expectedSum === undefined) return undefined;
    let unsignedSum = 8 * 0x20;
    let signedSum = 8 * 0x20;
    for (let i = 0; i < 512; i++) {
      if (i >= 148 && i < 156) continue;
      const b = block[i] ?? 0;
      unsignedSum += b;
      signedSum += (b << 24) >> 24;
    }
    if (unsignedSum !== expectedSum && signedSum !== expectedSum) return undefined;
    const size = parseTarOctalField(block, 124, 12);
    if (size === undefined || size < 0) return undefined;
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > archive.length) return undefined;
    const nextOffset = dataStart + ((size + 511) & ~511);
    const typeflag = block[156] ?? 0;
    if (typeflag === 0x4c || typeflag === 0x4b) return undefined;
    if (typeflag === 0x78 || typeflag === 0x67) {
      const paxText = archive.subarray(dataStart, dataEnd).toString('latin1');
      if (/(?:^|\n)\d+ (?:path|linkpath|size)=/.test(paxText)) return undefined;
      offset = nextOffset;
      continue;
    }
    if (typeflag !== 0 && typeflag !== 0x30 && typeflag !== 0x35) {
      throw new Error('Unsupported archive entry; policy packs may contain only regular files and directories');
    }
    const tarMode = parseTarOctalField(block, 100, 8);
    if (tarMode === undefined) return undefined;
    const rawName = readTarFieldUtf8(block, 0, 100);
    if (rawName === undefined || rawName === '') return undefined;
    let fullName = rawName;
    if (block.subarray(257, 262).toString('latin1') === 'ustar') {
      const prefix = readTarFieldUtf8(block, 345, 155);
      if (prefix === undefined) return undefined;
      if (prefix !== '') fullName = `${prefix}/${rawName}`;
    }
    if (fullName.includes('\\') || /[\x00-\x1f\x7f]/.test(fullName)) return undefined;
    if (posix.isAbsolute(fullName) || fullName.split('/').includes('..')) {
      throw new Error('Archive entry escapes the policy pack directory');
    }
    const isDir = typeflag === 0x35 || fullName.endsWith('/');
    if (isDir && size !== 0) return undefined;
    const entryBytes = archive.subarray(dataStart, dataEnd);
    if (!isDir && posix.basename(fullName).startsWith('._')) {
      if (
        process.platform === 'darwin'
        && entryBytes.length >= 4
        && entryBytes[0] === 0x00 && entryBytes[1] === 0x05 && entryBytes[2] === 0x16 && entryBytes[3] === 0x07
      ) {
        offset = nextOffset;
        continue;
      }
      return undefined;
    }
    const cleaned = posix.normalize(fullName).replace(/\/+$/, '');
    if (cleaned !== '' && cleaned !== '.') {
      if (posix.isAbsolute(cleaned) || cleaned === '..' || cleaned.startsWith('../')) {
        throw new Error('Archive entry escapes the policy pack directory');
      }
      if (cleaned.split('/').some((part) => isUnsafeWindowsEntry(part))) return undefined;
      entries.push({ relPath: cleaned, isDir, exec: (tarMode & 0o111) !== 0, data: entryBytes });
    }
    offset = nextOffset;
  }
  const extracted = join(stage, 'extracted');
  await mkdir(extracted, { mode: 0o700 });
  const createdDirs = new Set<string>([extracted]);
  const ensureExtractedDir = (dir: string): void => {
    if (createdDirs.has(dir)) return;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    let cur = dir;
    while (!createdDirs.has(cur) && cur.startsWith(`${extracted}${sep}`)) {
      createdDirs.add(cur);
      cur = dirname(cur);
    }
  };
  for (const entry of entries) {
    const dest = resolve(extracted, entry.relPath);
    if (!dest.startsWith(`${extracted}${sep}`)) {
      throw new Error('Archive entry escapes the policy pack directory');
    }
    if (entry.isDir) {
      ensureExtractedDir(dest);
    } else {
      ensureExtractedDir(dirname(dest));
      writeFileSync(dest, entry.data, { mode: entry.exec ? 0o700 : 0o600 });
    }
  }
  return extracted;
}

function decodeTarOctalEscapes(name: string): string {
  return name.replace(/(?:\\[0-3][0-7]{2})+/g, (escaped) =>
    Buffer.from(escaped.slice(1).split('\\').map((octal) => Number.parseInt(octal, 8))).toString('utf8'));
}

export function assertSafeTarListing(listing: string): void {
  const names = listing.split(/\r?\n/);
  if (names.some((name) => posix.isAbsolute(name) || name.split('/').includes('..'))) {
    throw new Error('Archive entry escapes the policy pack directory');
  }
  if (process.platform !== 'win32') return;
  const unsafe = names.find((name) => decodeTarOctalEscapes(name).split(/[\\/]/)
    .some((segment) => segment !== '.' && isUnsafeWindowsFilename(segment)));
  if (unsafe !== undefined) throw new Error(`Archive entry name is unsafe on Windows: ${JSON.stringify(unsafe)}`);
}

async function unpackTar(path: string, stage: string): Promise<string> {
  let extracted = await tryUnpackSimpleTarGzInProcess(path, stage);
  if (extracted === undefined) {
    const { stdout } = await exec('tar', ['-tvzf', path], tarOptions);
    if (stdout.split('\n').some((line) => line && !/^[-d]/.test(line))) {
      throw new Error('Unsupported archive entry; policy packs may contain only regular files and directories');
    }
    const { stdout: names } = await exec('tar', ['-tzf', path], tarOptions);
    assertSafeTarListing(names);
    extracted = join(stage, 'extracted');
    await mkdir(extracted, { mode: 0o700 });
    await exec('tar', ['-xzf', path, '-C', extracted, '--no-same-owner', '--no-same-permissions'], tarOptions);
  }
  if (await hasManifest(extracted)) return extracted;
  const roots: string[] = [];
  for (const entry of await readdir(extracted, { withFileTypes: true })) {
    if (entry.isDirectory() && await hasManifest(join(extracted, entry.name))) roots.push(join(extracted, entry.name));
  }
  const [root] = roots;
  if (root === undefined || roots.length !== 1) throw new Error(`Archive must contain one pack with ${manifestFile}`);
  return root;
}

function isGzip(prefix: Buffer): boolean {
  return prefix[0] === 0x1f && prefix[1] === 0x8b;
}

async function openPackArtifact(path: string, stage: string): Promise<{ directory: string; manifestOnly?: true }> {
  const { handle } = await openRegularFile(path);
  let gzip: boolean;
  try {
    const prefix = Buffer.alloc(2);
    await handle.read(prefix);
    gzip = isGzip(prefix);
  } finally {
    await handle.close();
  }
  if (gzip) return { directory: await unpackTar(path, stage) };
  const json = join(stage, 'json');
  await mkdir(json, { mode: 0o700 });
  await copyRegularFile(path, join(json, manifestFile));
  return { directory: json, manifestOnly: true };
}

async function preparePack(
  payload: PackPayload, stage: string, registration: PackRegistration, inspectAssets?: boolean,
): Promise<PreparedPack> {
  const folder = join(stage, 'pack');
  if (payload.kind === 'directory') {
    const sha256 = await captureDirectory(payload.path, folder).catch(async (error: unknown) => {
      if (inspectAssets) {
        const manifest = await readPackManifest(payload.path).catch(() => undefined);
        if (manifest !== undefined) inspectPackAssets(manifest, payload.path, registration.source);
      }
      throw error;
    });
    verifyPin(registration, sha256);
    return { folder, manifest: await readPackManifest(folder), sha256, treeSha256: sha256 };
  }
  const artifact = join(stage, 'artifact');
  await copyRegularFile(payload.path, artifact);
  const sha256 = await computeFileSha256(artifact);
  verifyPin(registration, sha256);
  const { directory, ...distribution } = await openPackArtifact(artifact, stage);
  const treeSha256 = await captureDirectory(directory, folder);
  return { folder, manifest: await readPackManifest(folder), sha256, treeSha256, artifact, ...distribution };
}

const defaultExecutor: PackSourceExecutor = (command, args, options) => {
  const launch = resolveCommandLaunch(command, args, options.env, options.cwd);
  return exec(launch.command, launch.args, { ...options, windowsVerbatimArguments: launch.windowsVerbatimArguments ?? false });
};

const defaultNpmExecutor: PackSourceExecutor = (command, args, options) => {
  const launcher = process.platform === 'win32' ? resolveExecutable(command, options.env) : undefined;
  if (launcher !== undefined && /\.(?:cmd|bat)$/i.test(launcher)) {
    const directory = dirname(launcher);
    const entry = join(directory, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (statSync(entry, { throwIfNoEntry: false })?.isFile()) {
      const node = resolveExecutable(join(directory, 'node.exe'), options.env) ?? process.execPath;
      return exec(node, [entry, ...args], options);
    }
  }
  return defaultExecutor(launcher ?? command, args, options);
};

async function fetchCustomPack(
  source: Extract<ParsedPackSource, { kind: 'custom' }>,
  stage: string,
  options: ResolvePackSourceOptions,
): Promise<PackPayload> {
  const resolver = options.customResolvers?.find(({ scheme }) => scheme.toLowerCase() === source.scheme);
  if (!resolver) throw new Error(`No custom resolver configured for ${source.scheme}`);
  const [command, ...args] = resolver.command;
  if (!command?.trim() || /\$\{(?:uri|dest)\}/.test(command)) throw new Error('Invalid custom pack resolver executable');
  const dest = join(stage, 'custom');
  await mkdir(dest, { mode: 0o700 });
  const expanded = args.map((arg) => arg.replace(/\$\{(uri|dest)\}/g, (_match: string, key: string) =>
    key === 'uri' ? source.uri : dest));
  await (options.executor ?? defaultExecutor)(command, expanded, { cwd: stage, env: options.env ?? process.env });
  return { kind: 'directory', path: dest };
}

function sourceIndexPath(cache: string, registration: PackRegistration): string {
  const key = [registration.id, registration.source, Object.entries(registration.headers ?? {}).sort()];
  const id = createHash('sha256').update(JSON.stringify(key)).digest('hex');
  return join(cache, 'sources', id + '.json');
}

function remoteCachePayloadKind(source: RemotePackSource): PackPayload['kind'] {
  switch (source.kind) {
    case 'custom':
    case 'git': return 'directory';
    case 'https':
    case 'npm':
    case 's3':
    case 'gs': return 'artifact';
  }
}

async function cachedPayload(cache: string, index: string): Promise<{
  payload: PackPayload; sha256: string; fetchedAtMs: number;
} | undefined> {
  let entry: unknown;
  try {
    entry = JSON.parse(await readFile(index, 'utf8'));
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) return undefined;
    throw error;
  }
  if (!isRecord(entry) || (entry.kind !== 'directory' && entry.kind !== 'artifact')
    || typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256)) throw new Error('Invalid pack cache entry');
  const parent = entry.kind === 'directory' ? 'snapshots' : 'artifacts';
  return {
    payload: { kind: entry.kind, path: join(cache, parent, entry.sha256) }, sha256: entry.sha256,
    fetchedAtMs: typeof entry.fetchedAt === 'string' ? Date.parse(entry.fetchedAt) : NaN,
  };
}

async function storeSource(prepared: PreparedPack, cache: string, index: string, nowMs = Date.now()): Promise<void> {
  const kind = prepared.artifact === undefined ? 'directory' : 'artifact';
  if (prepared.artifact !== undefined) {
    const dir = join(cache, 'artifacts');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await rename(prepared.artifact, join(dir, prepared.sha256));
  }
  await atomicWrite(index, JSON.stringify({ kind, sha256: prepared.sha256, fetchedAt: new Date(nowMs).toISOString() }) + '\n');
}

function archiveTreePath(cache: string, sha256: string): string {
  return join(cache, 'archive-trees', sha256 + '.json');
}

function archiveTreeChecksum(sha256: string, treeSha256: string): string {
  return computeConfigHash(['svega-archive-tree', 1, sha256, treeSha256]);
}

async function storeArchiveTree(cache: string, sha256: string, treeSha256: string): Promise<void> {
  const path = archiveTreePath(cache, sha256);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await requireRealDirectory(dirname(path));
  await atomicWrite(path, JSON.stringify({ version: 1, sha256, treeSha256, checksum: archiveTreeChecksum(sha256, treeSha256) }) + '\n');
}

async function verifiedSnapshot(cache: string, treeSha256: string): Promise<string> {
  const parent = join(cache, 'snapshots');
  await requireRealDirectory(parent);
  const snapshot = join(parent, treeSha256);
  if (await computeDirectorySha256(snapshot) !== treeSha256) throw new Error('Cached pack snapshot has changed');
  return snapshot;
}

async function archiveSnapshot(cache: string, sha256: string): Promise<string> {
  const path = archiveTreePath(cache, sha256);
  await requireRealDirectory(dirname(path));
  const entry: unknown = JSON.parse((await readRegularFile(path)).bytes.toString('utf8'));
  if (!isRecord(entry) || entry.version !== 1 || entry.sha256 !== sha256
    || typeof entry.treeSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.treeSha256)
    || entry.checksum !== archiveTreeChecksum(sha256, entry.treeSha256)) throw new Error('Invalid archive cache entry');
  return verifiedSnapshot(cache, entry.treeSha256);
}

export async function readVerifiedPinnedPackManifest(
  registration: PackRegistration,
  options: Pick<ResolvePackSourceOptions, 'cachePacksDir' | 'worktreeRoot'>,
): Promise<PolicyPackManifest | undefined> {
  if (!registration.sha256 || !/^[a-f0-9]{64}$/i.test(registration.sha256)) return undefined;
  const pin = registration.sha256.toLowerCase();
  try {
    const cache = await resolveProspectivePath(resolve(options.cachePacksDir));
    return await readPackManifest(await verifiedSnapshot(cache, pin).catch(() => archiveSnapshot(cache, pin)));
  } catch {
    return undefined;
  }
}

async function fetchHttpsPack(
  uri: string,
  stage: string,
  headers: Readonly<Record<string, string>>,
): Promise<PackPayload> {
  let url = new URL(uri);
  let requestHeaders = headers;
  const signal = AbortSignal.timeout(30_000);
  for (let redirects = 0; redirects <= 5; redirects++) {
    const response = await fetch(url, { headers: requestHeaders, redirect: 'manual', signal });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      const location = response.headers.get('location');
      if (!location) throw new Error('HTTPS pack redirect has no destination');
      const next = new URL(location, url);
      if (next.protocol !== 'https:') throw new Error('Pack redirect must use HTTPS');
      if (next.origin !== url.origin) requestHeaders = {};
      url = next;
    } else {
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error(`HTTPS pack request failed with status ${response.status}`);
      }
      const path = join(stage, 'download');
      await pipeline(response.body, createWriteStream(path, { flags: 'wx', mode: 0o600 }));
      return { kind: 'artifact', path };
    }
  }
  throw new Error('Too many HTTPS pack redirects');
}

async function fetchGitPack(
  source: Extract<ParsedPackSource, { kind: 'git' }>,
  stage: string,
  options: ResolvePackSourceOptions,
): Promise<PackPayload> {
  const dest = join(stage, 'git');
  const executor = options.executor ?? defaultExecutor;
  const env = { ...(options.env ?? process.env), GIT_TERMINAL_PROMPT: '0' };
  const git = (...args: readonly string[]) => executor('git', ['-c', 'core.hooksPath=' + join(stage, 'no-hooks'), ...args],
    { cwd: stage, env });
  await git('clone', '--no-checkout', '--no-recurse-submodules', '--', source.uri, dest);
  const ref = source.ref ?? 'HEAD';
  const revParse = (value: string) => git('-C', dest, 'rev-parse', '--verify', '--end-of-options', value + '^{commit}');
  let revision;
  try {
    revision = await revParse(ref);
  } catch (error) {
    if (source.ref === undefined || (ref.startsWith('refs/') && !ref.startsWith('refs/heads/'))) throw error;
    revision = await revParse('refs/remotes/origin/' + ref.replace(/^refs\/heads\//, ''));
  }
  const commit = revision?.stdout?.toString().trim();
  if (!commit || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) throw new Error('Invalid git pack commit');
  await git('-C', dest, 'checkout', '--detach', '--no-recurse-submodules', commit, '--');
  await rm(join(dest, '.git'), { recursive: true, force: true });
  const path = await realpath(join(dest, source.path ?? '.'));
  if (!isInside(await realpath(dest), path)) throw new Error('Git pack path must stay inside the clone');
  return { kind: 'directory', path };
}

async function fetchNpmPack(spec: string, stage: string, options: ResolvePackSourceOptions): Promise<PackPayload> {
  const dest = join(stage, 'npm');
  await mkdir(dest, { mode: 0o700 });
  await (options.executor ?? defaultNpmExecutor)('npm', ['pack', '--ignore-scripts', '--pack-destination', dest, '--', spec],
    { cwd: dest, env: options.env ?? process.env });
  const archives = (await readdir(dest, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith('.tgz'));
  const [archive] = archives;
  if (!archive || archives.length !== 1) throw new Error('npm pack must produce exactly one tarball');
  return { kind: 'artifact', path: join(dest, archive.name) };
}

async function fetchCloudPack(
  source: Extract<ParsedPackSource, { kind: 's3' | 'gs' }>,
  stage: string,
  options: ResolvePackSourceOptions,
): Promise<PackPayload> {
  const path = join(stage, 'cloud-object');
  const executor = options.executor ?? defaultExecutor;
  const settings = { cwd: stage, env: options.env ?? process.env };
  if (source.kind === 's3') {
    await executor('aws', ['s3', 'cp', source.uri, path], settings);
  } else {
    try {
      await executor('gcloud', ['storage', 'cp', source.uri, path], settings);
    } catch (error) {
      if (!hasErrorCode(error, 'ENOENT')) throw error;
      await executor('gsutil', ['cp', source.uri, path], settings);
    }
  }
  return { kind: 'artifact', path };
}

async function fetchRemotePack(
  source: RemotePackSource,
  stage: string,
  options: ResolvePackSourceOptions,
  registration: PackRegistration,
): Promise<PackPayload> {
  switch (source.kind) {
    case 'custom': return fetchCustomPack(source, stage, options);
    case 'git': return fetchGitPack(source, stage, options);
    case 'npm': return fetchNpmPack(source.spec, stage, options);
    case 'https': return fetchHttpsPack(source.uri, stage, expandEnvHeaders(registration.headers, options.env));
    case 's3':
    case 'gs': return fetchCloudPack(source, stage, options);
  }
}

async function locateRemotePack(
  source: RemotePackSource,
  stage: string,
  cache: string,
  index: string,
  options: ResolvePackSourceOptions,
  registration: PackRegistration,
): Promise<{ payload: PackPayload; cachedSha256?: string }> {
  if (!options.offline) {
    try {
      return { payload: await fetchRemotePack(source, stage, options, registration) };
    } catch (error) {
      if (options.forceRefresh || options.ttlSeconds !== undefined) throw error;
      const cached = await cachedPayload(cache, index);
      if (!cached) throw error;
      return { payload: cached.payload, cachedSha256: cached.sha256 };
    }
  }
  const cached = await cachedPayload(cache, index);
  if (!cached) throw new Error('Offline resolution requires an existing pack cache entry');
  return { payload: cached.payload, cachedSha256: cached.sha256 };
}

async function prepareFreshPack(
  cache: string,
  index: string,
  stage: string,
  options: ResolvePackSourceOptions,
  registration: PackRegistration,
): Promise<PreparedPack | undefined> {
  const { offline, forceRefresh, ttlSeconds, nowMs = Date.now() } = options;
  if (offline || forceRefresh || ttlSeconds === undefined) return undefined;
  try {
    const cached = await cachedPayload(cache, index);
    if (cached === undefined) return undefined;
    const ageMs = nowMs - cached.fetchedAtMs;
    if (!Number.isFinite(ageMs) || ageMs > ttlSeconds * 1000) return undefined;
    const cachedStage = join(stage, 'cache-hit');
    await mkdir(cachedStage, { mode: 0o700 });
    const prepared = await preparePack(cached.payload, cachedStage, registration, options.inspectAssets);
    return prepared.sha256 === cached.sha256 ? prepared : undefined;
  } catch {
    return undefined;
  }
}

export async function resolvePackSource(
  registration: PackRegistration,
  options: ResolvePackSourceOptions,
): Promise<ResolvedPackSource> {
  const { offline, forceRefresh, ttlSeconds, inspectAssets } = options;
  if (!offline && !forceRefresh && ttlSeconds !== undefined && (!Number.isFinite(ttlSeconds) || ttlSeconds < 0)) {
    throw new Error('Pack ttlSeconds must be finite and non-negative');
  }
  const root = resolve(options.worktreeRoot ?? process.cwd());
  const cache = await resolveProspectivePath(resolve(options.cachePacksDir));
  if (isInside(await realpath(root), cache)) throw new Error('Pack cache must be outside the target worktree');
  const source = parsePackSource(registration.source, root);
  const location: { local: string } | { remote: RemotePackSource } = source.kind === 'file' || source.kind === 'in-repo'
    ? { local: await localPackPath(source, root) }
    : { remote: source };
  if ('local' in location && isInside(location.local, cache)) {
    throw new Error('Pack cache must be outside the policy pack directory');
  }
  await mkdir(cache, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(cache, '.resolve-'));
  try {
    let payload: PackPayload;
    let cachedSha256: string | undefined;
    let index: string | undefined;
    if ('local' in location) {
      const kind = (await lstat(location.local)).isDirectory() ? 'directory' : 'artifact';
      payload = { kind, path: location.local };
    } else {
      index = sourceIndexPath(cache, registration);
      const fresh = await prepareFreshPack(cache, index, stage, options, registration);
      if (fresh !== undefined) {
        const packDir = await publishSnapshot(cache, fresh.folder, fresh.treeSha256);
        if (inspectAssets) inspectPackAssets(fresh.manifest, packDir, registration.source, fresh.manifestOnly);
        else inspectFormalDirAsset(fresh.manifest, packDir, registration.source, fresh.manifestOnly);
        if (fresh.artifact !== undefined && !fresh.manifestOnly) await storeArchiveTree(cache, fresh.sha256, fresh.treeSha256);
        return { packDir, manifest: fresh.manifest, sha256: fresh.sha256, cached: true, fromCache: true };
      }
      ({ payload, cachedSha256 } = await locateRemotePack(location.remote, stage, cache, index, options, registration));
    }
    const prepared = await preparePack(payload, stage, registration, inspectAssets);
    if (cachedSha256 !== undefined && prepared.sha256 !== cachedSha256) throw new Error('Cached pack SHA-256 mismatch');
    const packDir = await publishSnapshot(cache, prepared.folder, prepared.treeSha256);
    if (inspectAssets) inspectPackAssets(prepared.manifest, packDir, registration.source, prepared.manifestOnly);
    else inspectFormalDirAsset(prepared.manifest, packDir, registration.source, prepared.manifestOnly);
    if (prepared.artifact !== undefined && !prepared.manifestOnly) await storeArchiveTree(cache, prepared.sha256, prepared.treeSha256);
    if (index !== undefined && cachedSha256 === undefined) await storeSource(prepared, cache, index, options.nowMs);
    const cached = cachedSha256 !== undefined;
    return { packDir, manifest: prepared.manifest, sha256: prepared.sha256, cached,
      ...(ttlSeconds === undefined && forceRefresh === undefined ? {} : { fromCache: cached }) };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function resolveGzipArtifactSnapshot(
  registration: PackRegistration,
  cache: string,
  sha256: string,
): Promise<ResolvedPackSource> {
  const snapshot = await archiveSnapshot(cache, sha256).catch((cause: unknown) => {
    throw new Error(`Cached snapshot unavailable for archive pack ${registration.id}`, { cause });
  });
  const manifest = await readPackManifest(snapshot);
  inspectFormalDirAsset(manifest, snapshot, registration.source, false);
  return { packDir: snapshot, manifest, sha256, cached: true };
}

async function resolveCachedRemoteArtifact(
  registration: PackRegistration,
  cache: string,
  artifactPath: string,
  indexedSha256: string,
): Promise<ResolvedPackSource> {
  const artifact = await readVerifiedArtifact(artifactPath, registration, indexedSha256);
  if (artifact.gzip) return resolveGzipArtifactSnapshot(registration, cache, artifact.sha256);
  const manifest = validatePolicyPack(JSON.parse(artifact.bytes.toString('utf8')));
  inspectFormalDirAsset(manifest, dirname(artifactPath), registration.source, true);
  const treeSha256 = singleFileSnapshotSha256(artifact.bytes, artifact.executable);
  const snapshot = await verifiedSnapshot(cache, treeSha256).catch((cause: unknown) => {
    throw new Error(`Cached snapshot unavailable for JSON pack ${registration.id}`, { cause });
  });
  return { packDir: snapshot, manifest, sha256: artifact.sha256, cached: true };
}

export async function resolvePackSourceReadOnly(
  registration: PackRegistration,
  options: Pick<ResolvePackSourceOptions, 'cachePacksDir' | 'worktreeRoot'>,
): Promise<ResolvedPackSource> {
  const root = resolve(options.worktreeRoot ?? process.cwd());
  const cache = await resolveProspectivePath(resolve(options.cachePacksDir));
  if (options.worktreeRoot !== undefined && isInside(await realpath(root), cache)) {
    throw new Error('Pack cache must be outside the target worktree');
  }
  const source = parsePackSource(registration.source, root);
  if (source.kind === 'file' || source.kind === 'in-repo') {
    const local = await localPackPath(source, root);
    if (isInside(local, cache)) throw new Error('Pack cache must be outside the policy pack directory');
    const info = await lstat(local);
    if (info.isDirectory()) {
      const sha256 = await computeDirectorySha256(local);
      verifyPin(registration, sha256);
      const manifest = await readPackManifest(local);
      inspectFormalDirAsset(manifest, local, registration.source, false);
      return { packDir: local, manifest, sha256, cached: true };
    }
    const artifact = await readVerifiedArtifact(local, registration);
    if (!artifact.gzip) {
      const manifest = validatePolicyPack(JSON.parse(artifact.bytes.toString('utf8')));
      inspectFormalDirAsset(manifest, dirname(local), registration.source, true);
      return { packDir: dirname(local), manifest, sha256: artifact.sha256, cached: true };
    }
    return resolveGzipArtifactSnapshot(registration, cache, artifact.sha256);
  }
  const index = sourceIndexPath(cache, registration);
  const cached = await cachedPayload(cache, index);
  if (cached === undefined) throw new Error(`Pack ${registration.id} is not available in offline read-only cache.`);
  if (cached.payload.kind !== remoteCachePayloadKind(source)) throw new Error('Invalid pack cache entry');
  if (cached.payload.kind === 'artifact') {
    return resolveCachedRemoteArtifact(registration, cache, cached.payload.path, cached.sha256);
  }
  const sha256 = await computeDirectorySha256(cached.payload.path);
  verifyPin(registration, sha256);
  const manifest = await readPackManifest(cached.payload.path);
  inspectFormalDirAsset(manifest, cached.payload.path, registration.source, false);
  return { packDir: cached.payload.path, manifest, sha256, cached: true };
}
