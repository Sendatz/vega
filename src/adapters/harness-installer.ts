import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { cp, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isAgentHarness, resolveExecutable, resolveHarnessBinary } from '../core/agent-router.js';
import { ensureDir, writeJsonAtomic } from '../core/cache.js';
import { acquireLock, releaseLock } from '../core/lock.js';
import { BUNDLED_SKILLS } from '../core/skill-ecosystem.js';

export const ALL_HARNESSES = ['opencode', 'claude', 'codex', 'cursor', 'build', 'gemini', 'windsurf', 't3'] as const;
export type SupportedHarness = typeof ALL_HARNESSES[number];
export const SESSION_START_HARNESSES = ['claude', 'codex', 'gemini'] as const;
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
    t3: join(home, '.t3'),
  };
}

export function detectInstalledHarnesses(
  homeDir?: string, env: NodeJS.ProcessEnv = process.env,
): readonly SupportedHarness[] {
  const roots = harnessRoots(homeDir, env);
  return ALL_HARNESSES.filter((harness) => isInstalledHarness(harness, roots[harness], env));
}

function isInstalledHarness(harness: SupportedHarness, root: string, env: NodeJS.ProcessEnv): boolean {
  if (statSync(root, { throwIfNoEntry: false })?.isDirectory()) return true;
  return process.platform === 'win32'
    && (isAgentHarness(harness) ? resolveHarnessBinary(harness, env) : resolveExecutable(harness, env)) !== undefined;
}

export interface HarnessOptions {
  readonly svegaRoot: string;
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly svegaBin?: string;
}

export interface HarnessInstallOptions extends HarnessOptions {
  readonly harnesses: readonly SupportedHarness[];
  readonly dryRun?: boolean;
  readonly createSkillLink?: typeof symlink;
}

export interface HarnessStatus {
  readonly harness: SupportedHarness;
  readonly detected: boolean;
  readonly hookInstalled: boolean;
  readonly sessionStartInstalled?: boolean;
  readonly hookMode: 'native' | 'provider';
  readonly hookPath?: string;
  readonly skillsInstalled: number;
  readonly skillPaths: readonly string[];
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
const providerHarnesses = ['claude', 'codex', 'cursor', 'build'] as const;
type HookOwner = 'direct' | 't3';

const validHookTargets = new Set(['claude', 'codex', 'cursor', 'build', 'gemini']);
const openCodePluginPattern = /^import \{ spawnSync \} from 'node:child_process';[\s\S]*?const result = spawnSync\(("(?:[^"\\]|\\.)*"), \['hook', 'claude'\], \{/;

export function resolveDefaultSvegaBin(svegaRoot: string, invokedScript: string | undefined = process.argv[1]): string {
  const bundled = resolve(svegaRoot, 'bin', 'svega');
  if (!statSync(bundled, { throwIfNoEntry: false })?.isFile()) return 'svega';
  if (invokedScript !== undefined && invokedScript.trim() !== '') {
    const candidate = resolve(invokedScript);
    try {
      if (statSync(candidate, { throwIfNoEntry: false })?.isFile()
        && realpathSync(candidate) === realpathSync(bundled)) {
        return candidate;
      }
    } catch {
      return bundled;
    }
  }
  return bundled;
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

function isSvegaHookCommand(command: string, expectedTarget: string): boolean {
  const parsed = unquoteFirstShellToken(command);
  if (parsed === undefined || !isSvegaExecutableName(parsed.executable) || !validHookTargets.has(expectedTarget)) {
    return false;
  }
  const parts = parsed.rest.split(/\s+/);
  return (parts.length === 2 && parts[0] === 'hook' && parts[1] === expectedTarget)
    || (parts.length === 3 && parts[0] === 'hook' && parts[1] === 'session-start' && parts[2] === expectedTarget);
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

function isSvegaOpenCodePlugin(content: string | undefined): boolean {
  if (content === undefined) return false;
  const match = openCodePluginPattern.exec(content);
  if (match?.[1] === undefined) return false;
  try {
    const bin: unknown = JSON.parse(match[1]);
    return typeof bin === 'string' && content === openCodePlugin(bin);
  } catch {
    return false;
  }
}

function quoteShell(value: string): string {
  return /^[\w./-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

function openCodePlugin(bin: string): string {
  return `import { spawnSync } from 'node:child_process';

export const Svega = async ({ directory }) => ({
  'tool.execute.before': async ({ tool }, { args }) => {
    if (!['bash', 'write', 'edit', 'apply_patch'].includes(tool)) return;
    const payload = {
      tool_name: tool,
      tool_input: { ...args, command: args.command ?? args.patchText, file_path: args.filePath },
      cwd: directory
    };
    const result = spawnSync(${JSON.stringify(bin)}, ['hook', 'claude'], {
      input: JSON.stringify(payload), encoding: 'utf8'
    });
    if (result.status !== 0) throw new Error(result.stderr?.trim() || result.error?.message || 'Svega hook failed');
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

function skillMarkerContent(path: string, source: string): string {
  return JSON.stringify([path, source]) + '\n';
}

function skillOwnership(path: string, source: string): 'link' | 'copy' | undefined {
  const status = lstatSync(path, { throwIfNoEntry: false });
  if (status?.isSymbolicLink()) {
    const target = readlinkSync(path);
    const normalized = process.platform === 'win32'
      ? target.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '')
      : target;
    return relative(source, resolve(dirname(path), normalized)) === '' ? 'link' : undefined;
  }
  if (status?.isDirectory()) {
    const marker = join(path, skillMarker);
    if (lstatSync(marker, { throwIfNoEntry: false })?.isFile() && readText(marker) === skillMarkerContent(path, source)) {
      return 'copy';
    }
  }
  return undefined;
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

function hasHookEvent(
  config: Extract<HookConfig, { kind: 'json' }>,
  eventName: string,
  exactBin: boolean,
): boolean {
  const target = config.events.find(({ event }) => event === eventName);
  if (target === undefined) return false;
  const settings = readJson(config.path);
  const hooks = object(settings?.hooks, 'hooks');
  return entries(hooks, target.event).some((current) =>
    isDeepStrictEqual(current, target.entry) || (!exactBin && isSvegaHookEntry(config.harness, current)));
}

function hasHook(config: HookConfig | undefined, exactBin: boolean): boolean {
  if (config === undefined) return false;
  if (config.kind === 'plugin') {
    const text = readText(config.path);
    return text === config.content || (!exactBin && isSvegaOpenCodePlugin(text));
  }
  const settings = readJson(config.path);
  const hooks = object(settings?.hooks, 'hooks');
  return config.events.every(({ event, entry }) => entries(hooks, event).some((current) =>
    isDeepStrictEqual(current, entry) || (!exactBin && isSvegaHookEntry(config.harness, current))));
}

export function inspectHarnessStatuses(options: HarnessOptions): readonly HarnessStatus[] {
  const { roots, env, config, source, exactBin } = installation(options);
  return ALL_HARNESSES.map((harness) => {
    const definition = config(harness);
    const skillPaths = BUNDLED_SKILLS.flatMap((name) => {
      const path = join(roots[harness], 'skills', name);
      return skillOwnership(path, join(source, name)) ? [path] : [];
    });
    const sessionStartInstalled = isSessionStartHarness(harness) && definition?.kind === 'json'
      ? hasHookEvent(definition, 'SessionStart', exactBin)
      : undefined;
    return {
      harness,
      detected: isInstalledHarness(harness, roots[harness], env),
      hookMode: definition === undefined ? 'provider' : 'native',
      hookInstalled: definition === undefined
        ? providerHarnesses.some((provider) => hasHook(config(provider), exactBin))
        : hasHook(definition, exactBin),
      ...(sessionStartInstalled === undefined ? {} : { sessionStartInstalled }),
      ...(definition === undefined ? {} : { hookPath: definition.path }),
      skillsInstalled: skillPaths.length,
      skillPaths,
    };
  });
}

async function writeAtomic(path: string, content: string): Promise<void> {
  const destination = lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ? await realpath(path) : path;
  const parent = dirname(destination);
  await ensureDir(parent);
  const temporary = await mkdtemp(join(parent, '.svega-hook-'));
  try {
    const staged = join(temporary, 'hook');
    const mode = statSync(destination, { throwIfNoEntry: false })?.mode ?? 0o600;
    await writeFile(staged, content, { mode: mode & 0o777 });
    await rename(staged, destination);
  } finally {
    await rm(temporary, { recursive: true, force: true });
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
    if (!existing || (isSvegaOpenCodePlugin(text) && text !== config.content)) {
      await writeAtomic(config.path, config.content);
    }
  } else {
    const text = readText(config.path);
    if (text === config.content || isSvegaOpenCodePlugin(text)) {
      await rm(config.path);
    }
  }
}

async function installSkill(source: string, path: string, createLink: typeof symlink): Promise<boolean> {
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
    await writeFile(join(copy, skillMarker), skillMarkerContent(path, source), { flag: 'wx' });
    if (lstatSync(path, { throwIfNoEntry: false })) return false;
    await rename(copy, path);
    return true;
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

async function updateSkills(
  directory: string, sourceRoot: string, install: boolean, createLink = symlink, created?: InstalledSkill[],
): Promise<void> {
  if (install) await ensureDir(directory);
  for (const name of BUNDLED_SKILLS) {
    const path = join(directory, name);
    const source = join(sourceRoot, name);
    if (!install) await removeSkill({ path, source });
    else if (!lstatSync(path, { throwIfNoEntry: false }) && await installSkill(source, path, createLink)) {
      created?.push({ path, source });
    }
  }
}

async function installWindowsSkills(directories: readonly string[], source: string, createLink?: typeof symlink): Promise<void> {
  const created: InstalledSkill[] = [];
  try {
    for (const dir of directories) await updateSkills(dir, source, true, createLink, created);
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
  if (!options.dryRun && selected.size) {
    const lock = await acquireLock(configRoot, 'update');
    try {
      const windowsInstall = install && process.platform === 'win32';
      if (windowsInstall) {
        const directories = [...selected].map((harness) => join(roots[harness], 'skills'));
        await installWindowsSkills([...directories, shared], source, options.createSkillLink);
      }
      for (const harness of selected) {
        await updateHook(config(harness), configRoot, install);
        if (!windowsInstall) await updateSkills(join(roots[harness], 'skills'), source, install, options.createSkillLink);
      }
      if (selected.has('t3')) {
        const detected = detectInstalledHarnesses(options.homeDir, options.env);
        for (const provider of providerHarnesses) {
          if (!install || detected.includes(provider)) await updateHook(config(provider), configRoot, install, 't3');
        }
      }
      if (!windowsInstall) {
        const hasHarnessSkills = ALL_HARNESSES.some((harness) =>
          BUNDLED_SKILLS.some((name) => skillOwnership(join(roots[harness], 'skills', name), join(source, name))));
        if (install || !hasHarnessSkills) await updateSkills(shared, source, install, options.createSkillLink);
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
