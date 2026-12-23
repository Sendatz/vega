import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync, type Dirent } from 'node:fs';
import { cp, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { isAgentHarness, resolveExecutable, resolveHarnessBinary } from '../core/agent-router.js';
import { ensureDir, writeJsonAtomic } from '../core/cache.js';
import { acquireLock, releaseLock } from '../core/lock.js';
import { pathApiFor } from '../core/path-flavor.js';
import { BUNDLED_SKILLS, RETIRED_SKILLS } from '../core/skill-ecosystem.js';
import type { HarnessStatus, SupportedHarness } from '../types.js';

export type { HarnessStatus, SupportedHarness };

export const ALL_HARNESSES: readonly SupportedHarness[] = ['opencode', 'claude', 'codex', 'cursor', 'build', 'gemini', 'windsurf', 'devin', 't3'];
export const SESSION_START_HARNESSES = ['claude', 'codex', 'gemini', 'devin'] as const;
export type SessionStartHarness = typeof SESSION_START_HARNESSES[number];

const sessionStartSet: ReadonlySet<SupportedHarness> = new Set(SESSION_START_HARNESSES);

export function isSessionStartHarness(harness: SupportedHarness): harness is SessionStartHarness {
  return sessionStartSet.has(harness);
}

function harnessRoots(homeDir: string | undefined, env: NodeJS.ProcessEnv): Record<SupportedHarness, string> {
  const home = resolve(homeDir ?? (env.HOME || homedir()));
  return {
    opencode: join(env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode'),
    claude: resolve(env.CLAUDE_CONFIG_DIR || join(home, '.claude')),
    codex: resolve(env.CODEX_HOME || join(home, '.codex')),
    cursor: join(home, '.cursor'),
    build: join(home, '.grok'),
    gemini: join(resolve(env.GEMINI_CLI_HOME || home), '.gemini'),
    windsurf: join(home, '.codeium', 'windsurf'),
    devin: join(env.XDG_CONFIG_HOME || join(home, '.config'), 'devin'),
    t3: join(home, '.t3'),
  };
}

export function detectInstalledHarnesses(
  homeDir?: string, env: NodeJS.ProcessEnv = process.env,
): readonly SupportedHarness[] {
  const roots = harnessRoots(homeDir, env);
  const rootDirs = checkHarnessRootsExist(roots);
  return ALL_HARNESSES.filter((harness) =>
    rootDirs.get(roots[harness]) === true
    || (
      process.platform === 'win32'
      && (isAgentHarness(harness) ? resolveHarnessBinary(harness, env) : resolveExecutable(harness, env)) !== undefined
    ));
}

function checkHarnessRootsExist(roots: Record<SupportedHarness, string>): ReadonlyMap<string, boolean> {
  const parentListings = new Map<string, ReadonlyMap<string, Dirent> | null>();
  const readParent = (parent: string): ReadonlyMap<string, Dirent> | null => {
    const hit = parentListings.get(parent);
    if (hit !== undefined) return hit;
    try {
      const map = new Map<string, Dirent>();
      for (const entry of readdirSync(parent, { withFileTypes: true })) {
        map.set(entry.name, entry);
      }
      parentListings.set(parent, map);
      return map;
    } catch {
      parentListings.set(parent, null);
      return null;
    }
  };
  const result = new Map<string, boolean>();
  for (const harness of ALL_HARNESSES) {
    const root = roots[harness];
    if (result.has(root)) continue;
    const parent = dirname(root);
    const listing = parent !== root ? readParent(parent) : null;
    if (listing !== null) {
      const dirent = listing.get(relative(parent, root));
      if (dirent === undefined) {
        result.set(root, false);
        continue;
      }
      if (dirent.isDirectory()) {
        result.set(root, true);
        continue;
      }
      if (!dirent.isSymbolicLink()) {
        result.set(root, false);
        continue;
      }
    }
    result.set(root, statSync(root, { throwIfNoEntry: false })?.isDirectory() === true);
  }
  return result;
}

export interface HarnessOptions {
  readonly svegaRoot: string;
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly svegaBin?: string;
  readonly currentVersion?: string;
  readonly retiredSkills?: readonly string[];
}

export interface HarnessInstallOptions extends HarnessOptions {
  readonly harnesses: readonly SupportedHarness[];
  readonly dryRun?: boolean;
  readonly createSkillLink?: typeof symlink;
}

type JsonObject = Record<string, unknown>;

interface HookRegistration {
  readonly event: string;
  readonly entry: JsonObject;
}

type NativeJsonHarness = Exclude<SupportedHarness, 'opencode' | 't3'>;

type HookConfig =
  | {
    readonly kind: 'json';
    readonly harness: NativeJsonHarness;
    readonly path: string;
    readonly events: readonly HookRegistration[];
    readonly version?: 1;
  }
  | { readonly kind: 'plugin'; readonly harness: 'opencode'; readonly path: string; readonly content: string };

const agentMatcher = 'Bash|Shell|Edit|Write|MultiEdit|NotebookEdit|apply_patch';
const devinMatcher = 'exec|edit|write|create_file|delete_file|apply_patch|Bash|Edit|Write|MultiEdit';
const providerHarnesses = ['claude', 'codex', 'cursor', 'build'] as const;
type HookOwner = 'direct' | 't3';

const validHookTargets = new Set(['claude', 'codex', 'cursor', 'build', 'gemini', 'devin']);
const openCodePluginPattern = /^import \{ spawnSync(?: as spawnProcess)? \} from 'node:child_process';[\s\S]*?const result = spawnSync\(("(?:[^"\\]|\\.)*"), \['hook', 'claude'\], \{/;
const selfPackageRoot = (() => {
  try {
    return resolve(fileURLToPath(new URL('../..', import.meta.url)));
  } catch {
    return undefined;
  }
})();
const selfSkillsRoot = selfPackageRoot === undefined ? undefined : join(selfPackageRoot, 'skills');
let cachedSelfDefaultBin: { readonly invoked: string | undefined; readonly bin: string } | undefined;
const selfSkillTreeHashMemo = new Map<string, string | null>();
const selfSourceSkillDirMemo = new Map<string, boolean>();

export function resolveDefaultSvegaBin(svegaRoot: string, invokedScript: string | undefined = process.argv[1]): string {
  const resolvedRoot = resolve(svegaRoot);
  const canMemoSelf = selfPackageRoot !== undefined && resolvedRoot === selfPackageRoot && invokedScript === process.argv[1];
  if (canMemoSelf && cachedSelfDefaultBin !== undefined && cachedSelfDefaultBin.invoked === invokedScript) {
    return cachedSelfDefaultBin.bin;
  }
  const bundled = join(resolvedRoot, 'bin', 'svega');
  let resolvedBin = bundled;
  if (!statSync(bundled, { throwIfNoEntry: false })?.isFile()) {
    resolvedBin = 'svega';
  } else if (invokedScript !== undefined && invokedScript.trim() !== '') {
    const candidate = resolve(invokedScript);
    try {
      if (statSync(candidate, { throwIfNoEntry: false })?.isFile()
        && realpathSync(candidate) === realpathSync(bundled)) {
        resolvedBin = candidate;
      }
    } catch {
      resolvedBin = bundled;
    }
  }
  if (canMemoSelf) {
    cachedSelfDefaultBin = { invoked: invokedScript, bin: resolvedBin };
  }
  return resolvedBin;
}

function unquoteFirstShellToken(command: string): { readonly executable: string; readonly rest: string } | undefined {
  const trimmed = command.trim();
  if (!trimmed) return undefined;
  let index = 0;
  let executable = '';
  while (index < trimmed.length) {
    const char = trimmed[index];
    if (char === undefined || /\s/.test(char)) break;
    if (char === "'" || char === '"') {
      const end = trimmed.indexOf(char, index + 1);
      if (end === -1) return undefined;
      executable += trimmed.slice(index + 1, end);
      index = end + 1;
    } else {
      executable += char;
      index += 1;
    }
  }
  return executable ? { executable, rest: trimmed.slice(index).trim() } : undefined;
}

function isSvegaExecutableName(executable: string): boolean {
  const segments = executable.split(/[\\/]/);
  const base = segments[segments.length - 1]?.toLowerCase() ?? '';
  return base === 'svega' || base === 'svega.cmd' || base === 'svega.exe' || base === 'svega.bat';
}

function isSvegaHookCommandForEvent(command: string, expectedTarget: string, event: string): boolean {
  const parsed = unquoteFirstShellToken(command);
  if (parsed === undefined || !isSvegaExecutableName(parsed.executable) || !validHookTargets.has(expectedTarget)) {
    return false;
  }
  const parts = parsed.rest.split(/\s+/);
  if (event === 'SessionStart') {
    return parts.length === 3 && parts[0] === 'hook' && parts[1] === 'session-start' && parts[2] === expectedTarget;
  }
  return parts.length === 2 && parts[0] === 'hook' && parts[1] === expectedTarget;
}

function isSvegaHookCommand(command: string, expectedTarget: string): boolean {
  return isSvegaHookCommandForEvent(command, expectedTarget, 'PreToolUse')
    || isSvegaHookCommandForEvent(command, expectedTarget, 'SessionStart');
}

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSvegaHookEntry(harness: NativeJsonHarness, entry: unknown): boolean {
  if (!isPlainObject(entry)) return false;
  const target = harness === 'windsurf' ? 'claude' : harness;
  if (harness === 'cursor' || harness === 'windsurf') {
    return typeof entry.command === 'string' && isSvegaHookCommand(entry.command, target);
  }
  if (!Array.isArray(entry.hooks) || entry.hooks.length !== 1) return false;
  const first: unknown = entry.hooks[0];
  return isPlainObject(first) && first.type === 'command' && typeof first.command === 'string'
    && isSvegaHookCommand(first.command, target);
}

function isExpectedHookEntry(
  harness: NativeJsonHarness,
  event: string,
  current: unknown,
  expected: JsonObject,
  exactBin: boolean,
): boolean {
  if (isDeepStrictEqual(current, expected)) return true;
  if (exactBin || !isPlainObject(current)) return false;
  const target = harness === 'windsurf' ? 'claude' : harness;
  if (harness === 'cursor') {
    return current.matcher === expected.matcher
      && current.failClosed === true
      && typeof current.command === 'string'
      && isSvegaHookCommandForEvent(current.command, target, event);
  }
  if (harness === 'windsurf') {
    return current.show_output === true
      && typeof current.command === 'string'
      && isSvegaHookCommandForEvent(current.command, target, event);
  }
  if (current.matcher !== expected.matcher || !Array.isArray(current.hooks) || current.hooks.length !== 1) {
    return false;
  }
  const first: unknown = current.hooks[0];
  return isPlainObject(first)
    && first.type === 'command'
    && typeof first.command === 'string'
    && isSvegaHookCommandForEvent(first.command, target, event);
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function isSvegaOpenCodePlugin(content: string | undefined): boolean {
  if (content === undefined) return false;
  const match = openCodePluginPattern.exec(content);
  if (match?.[1] === undefined) return false;
  try {
    const bin: unknown = JSON.parse(match[1]);
    return typeof bin === 'string' && isSvegaExecutableName(bin) && content === openCodePlugin(bin);
  } catch {
    return false;
  }
}

function isRecognizedSvegaOpenCodePlugin(content: string | undefined): boolean {
  if (content === undefined) return false;
  if (isSvegaOpenCodePlugin(content)) return true;
  const hasV1Export = content.includes('export const Svega =') && content.includes("'tool.execute.before'");
  const hasV2Export = content.includes("id: 'svega-safety'") && content.includes("'execute.before'");
  return (hasV1Export || hasV2Export) && content.includes("['hook', 'claude']");
}

function quoteShell(value: string): string {
  if (/^[\w.-]+$/.test(value)) return value;
  if (pathApiFor(value) === win32 && !/[$\x60%!"]|\\\\/.test(value)) return `"${value}"`;
  return /^[\w./-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

function openCodePlugin(bin: string): string {
  const needsNode = pathApiFor(bin) === win32 && !/\.(?:exe|cmd|bat)$/i.test(bin);
  const spawnImport = needsNode
    ? "import { spawnSync as spawnProcess } from 'node:child_process';\nconst spawnSync = (file, args, options) => spawnProcess('node', [file, ...args], options);"
    : "import { spawnSync } from 'node:child_process';";
  return `${spawnImport}

function runSvegaHook(tool, args, directory) {
  if (!['bash', 'shell', 'write', 'edit', 'apply_patch'].includes(tool)) return;
  const input = args && typeof args === 'object' ? args : {};
  const payload = {
    tool_name: tool,
    tool_input: {
      ...input,
      command: input.command ?? input.patchText,
      file_path: input.filePath ?? input.file_path ?? input.path
    },
    cwd: directory ?? input.workdir ?? input.cwd ?? process.cwd()
  };
  const result = spawnSync(${JSON.stringify(bin)}, ['hook', 'claude'], {
    input: JSON.stringify(payload), encoding: 'utf8'
  });
  if (result.status !== 0) throw new Error(result.stderr?.trim() || result.error?.message || 'Svega hook failed');
}

export default {
  id: 'svega-safety',
  async setup(ctx) {
    await ctx.tool.hook('execute.before', (event) => {
      const directory = typeof ctx?.location === 'string' ? ctx.location : ctx?.location?.directory;
      runSvegaHook(event?.tool, event?.input, directory);
    });
  }
};

export const Svega = async ({ directory } = {}) => ({
  'tool.execute.before': async ({ tool }, { args }) => {
    runSvegaHook(tool, args, directory);
  }
});
`;
}

function hookConfig(harness: SupportedHarness, root: string, bin: string): HookConfig | undefined {
  const command = `${quoteShell(bin)} hook ${harness === 'windsurf' ? 'claude' : harness}`;
  const grouped = (event: string, matcher: string, hookCommand = command): HookRegistration => ({
    event, entry: { matcher, hooks: [{ type: 'command', command: hookCommand }] },
  });
  const sessionStartEvents = isSessionStartHarness(harness)
    ? [grouped('SessionStart', 'startup', `${quoteShell(bin)} hook session-start ${harness}`)]
    : [];
  switch (harness) {
    case 'opencode':
      return { kind: 'plugin', harness, path: join(root, 'plugins', 'svega-safety.js'), content: openCodePlugin(bin) };
    case 'claude':
    case 'codex':
    case 'build':
      return {
        kind: 'json',
        harness,
        path: join(root, harness === 'claude' ? 'settings.json' : harness === 'build' ? 'hooks/svega.json' : 'hooks.json'),
        events: [grouped('PreToolUse', agentMatcher), ...sessionStartEvents],
      };
    case 'gemini':
      return {
        kind: 'json', harness, path: join(root, 'settings.json'),
        events: [grouped('BeforeTool', 'run_shell_command|write_file|replace'), ...sessionStartEvents],
      };
    case 'cursor':
      return {
        kind: 'json', harness, path: join(root, 'hooks.json'), version: 1,
        events: [{ event: 'preToolUse', entry: { matcher: 'Shell|Edit|Write|Delete', command, failClosed: true } }],
      };
    case 'windsurf':
      return {
        kind: 'json', harness, path: join(root, 'hooks.json'),
        events: ['pre_run_command', 'pre_write_code'].map((event) => ({ event, entry: { command, show_output: true } })),
      };
    case 'devin':
      return {
        kind: 'json',
        harness,
        path: join(root, 'config.json'),
        events: [grouped('PreToolUse', devinMatcher), ...sessionStartEvents],
      };
    case 't3':
      return undefined;
  }
}

export function harnessHookEvents(harness: SupportedHarness): readonly string[] {
  const definition = hookConfig(harness, '.', 'svega');
  if (definition === undefined) return [];
  return definition.kind === 'plugin' ? ['tool.execute.before'] : definition.events.map(({ event }) => event);
}

function missing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}

function object(value: unknown, context: string): JsonObject {
  if (value === undefined) return {};
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) return { ...value };
  throw new Error(`${context} must be a JSON object`);
}

function readJson(path: string): JsonObject | undefined {
  const text = readText(path);
  return text === undefined ? undefined : object(JSON.parse(text), path);
}

function entries(hooks: JsonObject, event: string): readonly unknown[] {
  const value = hooks[event];
  if (value === undefined) return [];
  if (Array.isArray(value)) return value;
  throw new Error(`Hook event ${event} must be an array`);
}

const skillMarker = '.svega-managed-skill';
const altSkillMarker = '.svega-managed.json';
const reservedRootMarkers: ReadonlySet<string> = new Set([skillMarker, altSkillMarker]);
const SKILL_TREE_HASH_ALGORITHM = 'skill-tree-v1';

export interface ComputeSkillTreeHashOptions {
  readonly excludeRootMarkers?: boolean;
}

interface SkillTreeEntry {
  readonly kind: 'file' | 'empty-dir';
  readonly relPath: string;
  readonly fullPath: string;
}

export function computeSkillTreeHash(dir: string, options: ComputeSkillTreeHashOptions = {}): string {
  const excludeRootMarkers = options.excludeRootMarkers !== false;
  const collected: SkillTreeEntry[] = [];

  function walk(currentDir: string, relDir: string): void {
    const dirEntries = readdirSync(currentDir, { withFileTypes: true });
    let meaningfulCount = 0;
    for (const entry of dirEntries) {
      if (relDir === '' && excludeRootMarkers && reservedRootMarkers.has(entry.name)) {
        continue;
      }
      meaningfulCount += 1;
      const relPath = relDir === '' ? entry.name : `${relDir}/${entry.name}`;
      const fullPath = join(currentDir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`Unexpected symlink in skill tree: ${relPath}`);
      }
      if (entry.isDirectory()) {
        walk(fullPath, relPath);
      } else if (entry.isFile()) {
        collected.push({ kind: 'file', relPath, fullPath });
      } else {
        throw new Error(`Unexpected special file in skill tree: ${relPath}`);
      }
    }
    if (meaningfulCount === 0 && relDir !== '') {
      collected.push({ kind: 'empty-dir', relPath: relDir, fullPath: currentDir });
    }
  }

  walk(dir, '');
  collected.sort((a, b) => Buffer.compare(Buffer.from(a.relPath, 'utf8'), Buffer.from(b.relPath, 'utf8')));

  const hash = createHash('sha256');
  hash.update(`${SKILL_TREE_HASH_ALGORITHM}\0`);
  for (const item of collected) {
    const pathBytes = Buffer.from(item.relPath, 'utf8');
    if (item.kind === 'empty-dir') {
      hash.update('D\0');
      hash.update(`${pathBytes.byteLength}\0`);
      hash.update(pathBytes);
      hash.update('\0');
    } else {
      const content = readFileSync(item.fullPath);
      hash.update('F\0');
      hash.update(`${pathBytes.byteLength}\0`);
      hash.update(pathBytes);
      hash.update('\0');
      hash.update(`${content.byteLength}\0`);
      hash.update(content);
      hash.update('\0');
    }
  }
  return hash.digest('hex');
}

function safeComputeSkillTreeHash(dir: string): string | undefined {
  const resolvedDir = resolve(dir);
  if (selfSkillsRoot !== undefined && dirname(resolvedDir) === selfSkillsRoot) {
    if (selfSkillTreeHashMemo.has(resolvedDir)) {
      return selfSkillTreeHashMemo.get(resolvedDir) ?? undefined;
    }
    const computed = statSync(resolvedDir, { throwIfNoEntry: false })?.isDirectory()
      ? (() => { try { return computeSkillTreeHash(resolvedDir); } catch { return undefined; } })()
      : undefined;
    selfSkillTreeHashMemo.set(resolvedDir, computed ?? null);
    return computed;
  }
  if (!statSync(resolvedDir, { throwIfNoEntry: false })?.isDirectory()) return undefined;
  try {
    return computeSkillTreeHash(resolvedDir);
  } catch {
    return undefined;
  }
}

interface SkillOwnershipInfo {
  readonly kind: 'link' | 'copy';
  readonly version?: string;
  readonly skill?: string;
  readonly hashAlgorithm?: string;
  readonly contentHash?: string;
}

interface SkillMarkerMetadata {
  readonly version?: string;
  readonly skill?: string;
  readonly contentHash?: string;
}

function skillMarkerContent(path: string, source: string, meta: SkillMarkerMetadata = {}): string {
  return JSON.stringify({
    path,
    source,
    ...(meta.skill === undefined ? {} : { skill: meta.skill }),
    ...(meta.version === undefined ? {} : { version: meta.version }),
    ...(meta.contentHash === undefined ? {} : { hashAlgorithm: SKILL_TREE_HASH_ALGORITHM, contentHash: meta.contentHash }),
  }) + '\n';
}

function parseSkillMarker(
  text: string | undefined,
  expectedPath: string,
  expectedSource: string,
): {
  readonly owned: boolean;
  readonly version?: string;
  readonly skill?: string;
  readonly hashAlgorithm?: string;
  readonly contentHash?: string;
} {
  if (text === undefined) return { owned: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { owned: false };
  }
  if (Array.isArray(parsed) && parsed.length === 2 && parsed[0] === expectedPath && parsed[1] === expectedSource) {
    return { owned: true };
  }
  if (isPlainObject(parsed) && parsed.source === expectedSource) {
    const pathMatches = parsed.path === expectedPath
      || (parsed.path === undefined && typeof parsed.skill === 'string' && parsed.skill.trim() !== '');
    if (!pathMatches) return { owned: false };
    const version = typeof parsed.version === 'string' && parsed.version.trim() !== '' ? parsed.version : undefined;
    const skill = typeof parsed.skill === 'string' && parsed.skill.trim() !== '' ? parsed.skill : undefined;
    const hashAlgorithm = typeof parsed.hashAlgorithm === 'string' && parsed.hashAlgorithm.trim() !== ''
      ? parsed.hashAlgorithm
      : undefined;
    const contentHash = typeof parsed.contentHash === 'string' && /^[0-9a-f]{64}$/i.test(parsed.contentHash)
      ? parsed.contentHash.toLowerCase()
      : undefined;
    return {
      owned: true,
      ...(version === undefined ? {} : { version }),
      ...(skill === undefined ? {} : { skill }),
      ...(hashAlgorithm === undefined ? {} : { hashAlgorithm }),
      ...(contentHash === undefined ? {} : { contentHash }),
    };
  }
  return { owned: false };
}

function inspectSkillOwnership(
  path: string,
  source: string,
  status: { isSymbolicLink(): boolean; isDirectory(): boolean } | undefined = lstatSync(path, { throwIfNoEntry: false }),
): SkillOwnershipInfo | undefined {
  if (status?.isSymbolicLink()) {
    const target = readlinkSync(path);
    const normalized = process.platform === 'win32'
      ? target.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '')
      : target;
    return relative(source, resolve(dirname(path), normalized)) === '' ? { kind: 'link' } : undefined;
  }
  if (status?.isDirectory()) {
    for (const markerName of [skillMarker, altSkillMarker]) {
      const marker = join(path, markerName);
      if (lstatSync(marker, { throwIfNoEntry: false })?.isFile()) {
        const parsed = parseSkillMarker(readText(marker), path, source);
        if (parsed.owned) {
          return {
            kind: 'copy',
            ...(parsed.version === undefined ? {} : { version: parsed.version }),
            ...(parsed.skill === undefined ? {} : { skill: parsed.skill }),
            ...(parsed.hashAlgorithm === undefined ? {} : { hashAlgorithm: parsed.hashAlgorithm }),
            ...(parsed.contentHash === undefined ? {} : { contentHash: parsed.contentHash }),
          };
        }
      }
    }
  }
  return undefined;
}

function skillOwnership(path: string, source: string): 'link' | 'copy' | undefined {
  return inspectSkillOwnership(path, source)?.kind;
}

function installation(options: HarnessOptions) {
  const env = options.env ?? process.env;
  const home = resolve(options.homeDir ?? (env.HOME || homedir()));
  const roots = harnessRoots(home, env);
  const configRoot = join(env.XDG_CONFIG_HOME || join(home, '.config'), 'svega', 'harnesses');
  const bin = options.svegaBin ?? resolveDefaultSvegaBin(options.svegaRoot);
  return {
    roots, env, configRoot, shared: join(home, '.agents', 'skills'), source: resolve(options.svegaRoot, 'skills'),
    exactBin: options.svegaBin !== undefined,
    config: (harness: SupportedHarness) => hookConfig(harness, roots[harness], bin),
  };
}

interface HookInspection {
  readonly installed: boolean;
  readonly sessionStartInstalled?: boolean;
  readonly driftReasons: readonly string[];
  readonly conflicts: readonly string[];
}

function inspectHookConfig(config: HookConfig | undefined, exactBin: boolean): HookInspection {
  if (config === undefined) {
    return { installed: false, driftReasons: [], conflicts: [] };
  }
  if (config.kind === 'plugin') {
    const existing = lstatSync(config.path, { throwIfNoEntry: false });
    if (existing === undefined) {
      return { installed: false, driftReasons: ['OpenCode plugin svega-safety.js is missing'], conflicts: [] };
    }
    const text = readText(config.path);
    if (text === undefined) {
      return { installed: false, driftReasons: ['OpenCode plugin svega-safety.js is missing'], conflicts: [] };
    }
    if (sha256Text(text) === sha256Text(config.content) || (!exactBin && isSvegaOpenCodePlugin(text))) {
      return { installed: true, driftReasons: [], conflicts: [] };
    }
    if (isRecognizedSvegaOpenCodePlugin(text)) {
      return {
        installed: false,
        driftReasons: ['OpenCode plugin svega-safety.js content differs from expected'],
        conflicts: [],
      };
    }
    return {
      installed: false,
      driftReasons: [],
      conflicts: [`Existing OpenCode plugin at ${config.path} is not managed by Vega`],
    };
  }

  let settings: JsonObject | undefined;
  let hooks: JsonObject;
  try {
    settings = readJson(config.path);
    hooks = object(settings?.hooks, 'hooks');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      installed: false,
      ...(isSessionStartHarness(config.harness) ? { sessionStartInstalled: false } : {}),
      driftReasons: [],
      conflicts: [`Malformed hook settings at ${config.path}: ${detail}`],
    };
  }

  const driftReasons: string[] = [];
  if (settings === undefined) {
    driftReasons.push(`Hook configuration file is missing (${config.path})`);
    return {
      installed: false,
      ...(isSessionStartHarness(config.harness) ? { sessionStartInstalled: false } : {}),
      driftReasons,
      conflicts: [],
    };
  }

  if (config.version !== undefined && settings.version !== config.version) {
    driftReasons.push(`Missing or mismatched hooks version (expected ${config.version})`);
  }

  let sessionStartInstalled: boolean | undefined = isSessionStartHarness(config.harness) ? true : undefined;
  for (const { event, entry } of config.events) {
    let eventEntries: readonly unknown[];
    try {
      eventEntries = entries(hooks, event);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        installed: false,
        ...(isSessionStartHarness(config.harness) ? { sessionStartInstalled: false } : {}),
        driftReasons: [],
        conflicts: [`Invalid hook event ${event} in ${config.path}: ${detail}`],
      };
    }
    const matchingCount = eventEntries.filter((current) =>
      isExpectedHookEntry(config.harness, event, current, entry, exactBin),
    ).length;
    const managedCount = eventEntries.filter((current) =>
      isDeepStrictEqual(current, entry) || isSvegaHookEntry(config.harness, current),
    ).length;

    if (matchingCount === 0) {
      driftReasons.push(`Missing or mismatched ${event} hook`);
      if (event === 'SessionStart') sessionStartInstalled = false;
    } else if (managedCount > 1) {
      driftReasons.push(`Duplicate Vega hook entries in ${event}`);
      if (event === 'SessionStart') sessionStartInstalled = false;
    }
  }

  return {
    installed: driftReasons.length === 0,
    ...(sessionStartInstalled === undefined ? {} : { sessionStartInstalled }),
    driftReasons,
    conflicts: [],
  };
}

export function listHarnessHookPaths(
  options: HarnessOptions,
): readonly { readonly harness: SupportedHarness; readonly hookPath: string }[] {
  const { config } = installation(options);
  const out: { readonly harness: SupportedHarness; readonly hookPath: string }[] = [];
  for (const harness of ALL_HARNESSES) {
    const def = config(harness);
    if (def !== undefined) out.push({ harness, hookPath: def.path });
  }
  return out;
}

export function inspectHarnessStatuses(options: HarnessOptions): readonly HarnessStatus[] {
  const { roots, env, config, source, exactBin } = installation(options);
  const rootDirExists = checkHarnessRootsExist(roots);
  const retiredNames = options.retiredSkills ?? RETIRED_SKILLS;
  const hookInspectionByHarness = new Map<SupportedHarness, HookInspection>();
  const desiredHashes = new Map<string, string | undefined>();
  const getDesiredHash = (name: string): string | undefined => {
    if (!desiredHashes.has(name)) {
      desiredHashes.set(name, safeComputeSkillTreeHash(join(source, name)));
    }
    return desiredHashes.get(name);
  };
  const isSelfSource = selfSkillsRoot !== undefined && source === selfSkillsRoot;
  const sourceDirExistsMemo = isSelfSource ? selfSourceSkillDirMemo : new Map<string, boolean>();
  const isSourceSkillDir = (name: string, sourceDir: string): boolean => {
    let hit = sourceDirExistsMemo.get(name);
    if (hit === undefined) {
      hit = statSync(sourceDir, { throwIfNoEntry: false })?.isDirectory() === true;
      sourceDirExistsMemo.set(name, hit);
    }
    return hit;
  };
  const getHookInspection = (targetHarness: SupportedHarness, def: HookConfig | undefined): HookInspection | undefined => {
    if (def === undefined) return undefined;
    const cached = hookInspectionByHarness.get(targetHarness);
    if (cached !== undefined) return cached;
    const computed: HookInspection = rootDirExists.get(roots[targetHarness]) === true
      ? inspectHookConfig(def, exactBin)
      : def.kind === 'plugin'
        ? { installed: false, driftReasons: ['OpenCode plugin svega-safety.js is missing'], conflicts: [] }
        : {
            installed: false,
            ...(isSessionStartHarness(def.harness) ? { sessionStartInstalled: false } : {}),
            driftReasons: [`Hook configuration file is missing (${def.path})`],
            conflicts: [],
          };
    hookInspectionByHarness.set(targetHarness, computed);
    return computed;
  };

  return ALL_HARNESSES.map((harness) => {
    const rootIsDir = rootDirExists.get(roots[harness]) === true;
    const definition = config(harness);
    const skillPaths: string[] = [];
    const missingSkills: string[] = [];
    const brokenSkills: string[] = [];
    const staleSkills: string[] = [];
    const modifiedSkills: string[] = [];
    const skillsDir = join(roots[harness], 'skills');
    const skillsDirEntry = rootIsDir ? lstatSync(skillsDir, { throwIfNoEntry: false }) : undefined;
    let retiredSkills: readonly string[];

    if (skillsDirEntry === undefined) {
      missingSkills.push(...BUNDLED_SKILLS);
      retiredSkills = [];
    } else {
      const presentDirents = skillsDirEntry.isDirectory()
        ? (() => {
            try {
              const map = new Map<string, Dirent>();
              for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
                map.set(entry.name, entry);
              }
              return map;
            } catch {
              return undefined;
            }
          })()
        : undefined;
      for (const name of BUNDLED_SKILLS) {
        if (presentDirents !== undefined && !presentDirents.has(name)) {
          missingSkills.push(name);
          continue;
        }
        const path = join(skillsDir, name);
        const sourceDir = join(source, name);
        const entryStat = presentDirents !== undefined ? presentDirents.get(name) : lstatSync(path, { throwIfNoEntry: false });
        if (entryStat === undefined) {
          missingSkills.push(name);
          continue;
        }
        if (entryStat.isSymbolicLink()) {
          const ownership = inspectSkillOwnership(path, sourceDir, entryStat);
          if (ownership?.kind === 'link') {
            if (isSourceSkillDir(name, sourceDir)) {
              skillPaths.push(path);
            } else {
              brokenSkills.push(name);
            }
          } else {
            const targetExists = statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
            if (!targetExists) {
              brokenSkills.push(name);
            }
          }
          continue;
        }
        if (entryStat.isDirectory()) {
          const ownership = inspectSkillOwnership(path, sourceDir, entryStat);
          if (ownership?.kind === 'copy') {
            skillPaths.push(path);
            const desiredHash = getDesiredHash(name);
            const onDiskHash = safeComputeSkillTreeHash(path);
            if (onDiskHash === undefined) {
              modifiedSkills.push(name);
            } else if (desiredHash !== undefined) {
              if (onDiskHash === desiredHash) {
                continue;
              }
              if (ownership.contentHash !== undefined) {
                if (onDiskHash === ownership.contentHash) {
                  staleSkills.push(name);
                } else {
                  modifiedSkills.push(name);
                }
              } else {
                staleSkills.push(name);
              }
            } else if (options.currentVersion !== undefined && ownership.version !== options.currentVersion) {
              staleSkills.push(name);
            }
          }
        }
      }

      retiredSkills = retiredNames.filter((name) => {
        if (presentDirents !== undefined && !presentDirents.has(name)) return false;
        const entryStat = presentDirents !== undefined ? presentDirents.get(name) : undefined;
        return inspectSkillOwnership(join(skillsDir, name), join(source, name), entryStat) !== undefined;
      });
    }

    const hookInspection = getHookInspection(harness, definition);
    const hookInstalled = definition === undefined
      ? providerHarnesses.some((provider) => getHookInspection(provider, config(provider))?.installed === true)
      : (hookInspection?.installed ?? false);
    const sessionStartInstalled = hookInspection?.sessionStartInstalled;
    const detected = rootIsDir
      || (
        process.platform === 'win32'
        && (isAgentHarness(harness) ? resolveHarnessBinary(harness, env) : resolveExecutable(harness, env)) !== undefined
      );

    return {
      harness,
      detected,
      hookMode: definition === undefined ? 'provider' : 'native',
      hookInstalled,
      ...(sessionStartInstalled === undefined ? {} : { sessionStartInstalled }),
      ...(definition === undefined ? {} : { hookPath: definition.path }),
      ...(hookInspection !== undefined && hookInspection.driftReasons.length > 0
        ? { hookDriftReasons: hookInspection.driftReasons }
        : {}),
      ...(hookInspection !== undefined && hookInspection.conflicts.length > 0
        ? { hookConflicts: hookInspection.conflicts }
        : {}),
      skillsInstalled: skillPaths.length,
      expectedSkillsCount: BUNDLED_SKILLS.length,
      skillPaths,
      ...(missingSkills.length > 0 ? { missingSkills } : {}),
      ...(brokenSkills.length > 0 ? { brokenSkills } : {}),
      ...(staleSkills.length > 0 ? { staleSkills } : {}),
      ...(modifiedSkills.length > 0 ? { modifiedSkills } : {}),
      ...(retiredSkills.length > 0 ? { retiredSkills } : {}),
    };
  });
}

let hookWriteSeq = 0;

async function writeAtomic(path: string, content: string): Promise<void> {
  const existingLstat = lstatSync(path, { throwIfNoEntry: false });
  const destination = existingLstat?.isSymbolicLink() ? await realpath(path) : path;
  const parent = dirname(destination);
  await ensureDir(parent);
  const destStat = existingLstat !== undefined && !existingLstat.isSymbolicLink()
    ? existingLstat
    : statSync(destination, { throwIfNoEntry: false });
  const mode = destStat?.mode ?? 0o600;
  const staged = join(parent, `.svega-hook-${process.pid}-${++hookWriteSeq}.tmp`);
  try {
    await writeFile(staged, content, { mode: mode & 0o777, flag: 'wx' });
    await rename(staged, destination);
  } catch (error) {
    await rm(staged, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function updateJsonHooks(
  config: Extract<HookConfig, { kind: 'json' }>, configRoot: string, install: boolean, owner: HookOwner,
): Promise<void> {
  const statePath = join(configRoot, createHash('sha256').update(config.path).digest('hex') + '.json');
  const state = readJson(statePath);
  const owners: readonly unknown[] = Array.isArray(state?.owners) ? state.owners : [];
  if (!install && (state === undefined || !owners.includes(owner))) return;
  if (!install && owners.length > 1) {
    await writeJsonAtomic(statePath, { ...state, owners: owners.filter((current) => current !== owner) });
    return;
  }

  const originalRaw = readText(config.path);
  const original = originalRaw === undefined ? undefined : object(JSON.parse(originalRaw), config.path);
  const settings = { ...original };
  const hooks = object(settings.hooks, 'hooks');
  const owned = object(state?.events, 'installed hook events');

  if (install) {
    let changed = false;
    let stateChanged = state !== undefined && !owners.includes(owner);
    for (const { event, entry } of config.events) {
      const current = entries(hooks, event);
      const previous = Object.hasOwn(owned, event) ? object(owned[event], 'installed hook') : undefined;
      const isManaged = (value: unknown): boolean => isDeepStrictEqual(value, entry)
        || (previous !== undefined && isDeepStrictEqual(value, previous.entry))
        || isSvegaHookEntry(config.harness, value);
      let inserted = false;
      const next: unknown[] = [];
      for (const value of current) {
        if (!isManaged(value)) {
          next.push(value);
        } else if (!inserted) {
          next.push(entry);
          inserted = true;
        }
      }
      if (!inserted) next.push(entry);
      if (!isDeepStrictEqual(current, next)) {
        const hadEvent = previous !== undefined && typeof previous.hadEvent === 'boolean'
          ? previous.hadEvent
          : Object.hasOwn(hooks, event);
        owned[event] = { hadEvent, entry };
        hooks[event] = next;
        changed = true;
        stateChanged = true;
      } else if (previous !== undefined && !isDeepStrictEqual(previous.entry, entry)) {
        owned[event] = { hadEvent: previous.hadEvent === true, entry };
        stateChanged = true;
      }
    }
    const needsVersion = config.version !== undefined && settings.version === undefined;
    if (!changed && !stateChanged && !needsVersion) return;
    if (stateChanged || state !== undefined || changed) {
      const savedOriginal = typeof state?.originalText === 'string' ? state.originalText : originalRaw;
      await writeJsonAtomic(statePath, {
        hadFile: state?.hadFile ?? (original !== undefined),
        hadHooks: state?.hadHooks ?? Object.hasOwn(settings, 'hooks'),
        addedVersion: state?.addedVersion ?? needsVersion,
        ...(savedOriginal === undefined ? {} : { originalText: savedOriginal }),
        events: owned,
        owners: [...new Set([...owners, owner])],
      });
    }
    settings.hooks = hooks;
    if (needsVersion) settings.version = config.version;
  } else {
    for (const [event, saved] of Object.entries(owned)) {
      if (!Object.hasOwn(hooks, event)) continue;
      const { hadEvent, entry } = object(saved, 'installed hook');
      const current = entries(hooks, event);
      const exactIndex = current.findIndex((value) => isDeepStrictEqual(value, entry));
      const remaining = exactIndex !== -1
        ? current.filter((value, position) => position !== exactIndex && !isSvegaHookEntry(config.harness, value))
        : current.filter((value) => !isSvegaHookEntry(config.harness, value));
      if (remaining.length === current.length) continue;
      if (remaining.length || hadEvent === true) hooks[event] = remaining;
      else delete hooks[event];
    }
    if (Object.keys(hooks).length) settings.hooks = hooks;
    else if (state?.hadHooks === false) delete settings.hooks;
    else if (Object.hasOwn(settings, 'hooks')) settings.hooks = hooks;
    if (state?.addedVersion === true && settings.version === config.version && !Object.hasOwn(settings, 'hooks')) {
      delete settings.version;
    }
  }

  if (!install && !Object.keys(settings).length && state?.hadFile === false) {
    await rm(config.path, { force: true });
  } else if ((install || original !== undefined) && !isDeepStrictEqual(original, settings)) {
    let serialized = JSON.stringify(settings, null, 2) + '\n';
    if (!install && typeof state?.originalText === 'string') {
      try {
        if (isDeepStrictEqual(settings, JSON.parse(state.originalText))) serialized = state.originalText;
      } catch {
        serialized = JSON.stringify(settings, null, 2) + '\n';
      }
    }
    await writeAtomic(config.path, serialized);
  }
  if (!install) await rm(statePath, { force: true });
}

async function updateHook(
  config: HookConfig | undefined, configRoot: string, install: boolean, owner: HookOwner = 'direct',
): Promise<void> {
  if (config === undefined) return;
  if (config.kind === 'json') {
    await updateJsonHooks(config, configRoot, install, owner);
  } else if (install) {
    const existing = lstatSync(config.path, { throwIfNoEntry: false });
    const text = existing ? readText(config.path) : undefined;
    if (!existing || (isRecognizedSvegaOpenCodePlugin(text) && text !== config.content)) {
      await writeAtomic(config.path, config.content);
    }
  } else {
    const text = readText(config.path);
    if (text === config.content || isRecognizedSvegaOpenCodePlugin(text)) {
      await rm(config.path);
    }
  }
}

async function installSkill(
  source: string,
  path: string,
  createLink: typeof symlink,
  getMeta: () => SkillMarkerMetadata,
): Promise<boolean> {
  if (process.platform !== 'win32') {
    await createLink(source, path, 'dir');
    return true;
  }
  try {
    await createLink(source, path, 'junction');
    return true;
  } catch {
    if (lstatSync(path, { throwIfNoEntry: false })) return false;
  }
  const stage = await mkdtemp(join(dirname(path), '.svega-skill-'));
  try {
    const copy = join(stage, 'skill');
    await cp(source, copy, { recursive: true });
    await writeFile(join(copy, skillMarker), skillMarkerContent(path, source, getMeta()), { flag: 'wx' });
    if (lstatSync(path, { throwIfNoEntry: false })) return false;
    await rename(copy, path);
    return true;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function refreshCopySkill(source: string, path: string, meta: SkillMarkerMetadata): Promise<void> {
  const stage = await mkdtemp(join(dirname(path), '.svega-skill-'));
  const backup = join(stage, 'backup');
  let movedOld = false;
  try {
    const copy = join(stage, 'skill');
    await cp(source, copy, { recursive: true });
    await writeFile(join(copy, skillMarker), skillMarkerContent(path, source, meta), { flag: 'wx' });
    await rename(path, backup);
    movedOld = true;
    await rename(copy, path);
  } catch (error) {
    if (movedOld && !lstatSync(path, { throwIfNoEntry: false })) {
      await rename(backup, path).catch(() => undefined);
    }
    throw error;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

interface InstalledSkill {
  readonly path: string;
  readonly source: string;
}

async function removeSkill({ path, source }: InstalledSkill): Promise<void> {
  const ownership = skillOwnership(path, source);
  if (ownership !== undefined) await rm(path, { recursive: ownership === 'copy' });
}

interface UpdateSkillsOptions {
  readonly createLink?: typeof symlink;
  readonly created?: InstalledSkill[];
  readonly currentVersion?: string;
  readonly retiredSkills?: readonly string[];
  readonly desiredHashMemo?: Map<string, string | null>;
}

async function updateSkills(
  directory: string,
  sourceRoot: string,
  install: boolean,
  options: UpdateSkillsOptions = {},
): Promise<void> {
  const createLink = options.createLink ?? symlink;
  const retired = options.retiredSkills ?? RETIRED_SKILLS;
  const hashMemo = options.desiredHashMemo ?? new Map<string, string | null>();
  const getDesiredHash = (name: string, source: string): string | undefined => {
    if (hashMemo.has(name)) return hashMemo.get(name) ?? undefined;
    const computed = safeComputeSkillTreeHash(source);
    hashMemo.set(name, computed ?? null);
    return computed;
  };
  if (install) await ensureDir(directory);
  const presentNames = (() => {
    try { return new Set<string>(readdirSync(directory)); } catch { return install ? undefined : new Set<string>(); }
  })();
  for (const name of BUNDLED_SKILLS) {
    const path = join(directory, name);
    const source = join(sourceRoot, name);
    if (!install) {
      if (presentNames === undefined || presentNames.has(name)) await removeSkill({ path, source });
      continue;
    }
    const buildMeta = (): SkillMarkerMetadata => {
      const desiredHash = getDesiredHash(name, source);
      return {
        skill: name,
        ...(options.currentVersion === undefined ? {} : { version: options.currentVersion }),
        ...(desiredHash === undefined ? {} : { contentHash: desiredHash }),
      };
    };
    const existingEntry = presentNames !== undefined && !presentNames.has(name)
      ? undefined
      : lstatSync(path, { throwIfNoEntry: false });
    if (!existingEntry) {
      if (await installSkill(source, path, createLink, buildMeta)) {
        options.created?.push({ path, source });
      }
    } else {
      const ownership = inspectSkillOwnership(path, source, existingEntry);
      if (ownership?.kind === 'copy') {
        const desiredHash = getDesiredHash(name, source);
        const onDiskHash = safeComputeSkillTreeHash(path);
        const shouldRefresh = desiredHash !== undefined && onDiskHash !== undefined
          ? onDiskHash !== desiredHash && (ownership.contentHash === undefined || onDiskHash === ownership.contentHash)
          : (options.currentVersion !== undefined && ownership.version !== options.currentVersion);
        if (shouldRefresh) {
          await refreshCopySkill(source, path, buildMeta());
        }
      }
    }
  }
  for (const name of retired) {
    if (presentNames === undefined || presentNames.has(name)) {
      await removeSkill({ path: join(directory, name), source: join(sourceRoot, name) });
    }
  }
}

async function installWindowsSkills(
  directories: readonly string[],
  source: string,
  options: Omit<UpdateSkillsOptions, 'created'> = {},
): Promise<void> {
  const created: InstalledSkill[] = [];
  try {
    for (const dir of directories) await updateSkills(dir, source, true, { ...options, created });
  } catch (cause) {
    const results = await Promise.allSettled(created.map(removeSkill));
    const failures = results.flatMap((result) => result.status === 'rejected' ? [result.reason as unknown] : []);
    if (failures.length) throw new AggregateError([cause, ...failures], 'Windows skill install and rollback failed');
    throw cause;
  }
}

async function updateHarnesses(options: HarnessInstallOptions, install: boolean): Promise<readonly HarnessStatus[]> {
  const { roots, configRoot, shared, source, config } = installation(options);
  const selected = new Set(options.harnesses);
  const skillOptions: Omit<UpdateSkillsOptions, 'created'> = {
    desiredHashMemo: new Map<string, string | null>(),
    ...(options.createSkillLink === undefined ? {} : { createLink: options.createSkillLink }),
    ...(options.currentVersion === undefined ? {} : { currentVersion: options.currentVersion }),
    ...(options.retiredSkills === undefined ? {} : { retiredSkills: options.retiredSkills }),
  };
  if (!options.dryRun && selected.size) {
    const lock = await acquireLock(configRoot, 'update');
    try {
      const windowsInstall = install && process.platform === 'win32';
      if (windowsInstall) {
        const directories = [...selected].map((harness) => join(roots[harness], 'skills'));
        await installWindowsSkills([...directories, shared], source, skillOptions);
      }
      for (const harness of selected) {
        await updateHook(config(harness), configRoot, install);
        if (!windowsInstall) await updateSkills(join(roots[harness], 'skills'), source, install, skillOptions);
      }
      if (selected.has('t3')) {
        const detected = detectInstalledHarnesses(options.homeDir, options.env);
        for (const provider of providerHarnesses) {
          if (!install || detected.includes(provider)) await updateHook(config(provider), configRoot, install, 't3');
        }
      }
      if (!windowsInstall) {
        const shouldUpdateShared = install || !ALL_HARNESSES.some((harness) =>
          BUNDLED_SKILLS.some((name) => skillOwnership(join(roots[harness], 'skills', name), join(source, name))));
        if (shouldUpdateShared) await updateSkills(shared, source, install, skillOptions);
      }
    } finally {
      await releaseLock(lock);
    }
  }
  return inspectHarnessStatuses(options).filter(({ harness }) => selected.has(harness));
}

export function installHarnesses(options: HarnessInstallOptions): Promise<readonly HarnessStatus[]> {
  return updateHarnesses(options, true);
}

export function uninstallHarnesses(options: HarnessInstallOptions): Promise<readonly HarnessStatus[]> {
  return updateHarnesses(options, false);
}
