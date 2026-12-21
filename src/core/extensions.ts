import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  type Dirent,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { ConventionDefinition, PackageManager, SkillExtensionDefinition, WorkflowHookDefinition } from '../types.js';

export interface ExtensionsConfig {
  readonly version: 1;
  readonly workflows: readonly WorkflowHookDefinition[];
  readonly skills: readonly SkillExtensionDefinition[];
  readonly conventions: readonly ConventionDefinition[];
}

export interface DiscoveredConventionFile extends ConventionDefinition {
  readonly kind: 'instructions' | 'contributing' | 'pull-request-template' | 'rules';
}

export interface DiscoveredRepoSkill extends SkillExtensionDefinition {
  readonly name: string;
  readonly source: 'claude' | 'agents' | 'cursor';
}

export interface WorkflowSuggestion {
  readonly worktreeRoot: string;
  readonly packageManager?: PackageManager;
  readonly workflows: readonly WorkflowHookDefinition[];
}

export function discoverRepoConventions(
  worktreeRoot: string,
  preloadedRootEntries?: readonly Dirent[],
): readonly DiscoveredConventionFile[] {
  const rootEntries = preloadedRootEntries ?? readDirectory(worktreeRoot);
  const rootFiles = new Set<string>();
  const rootDirs = new Set<string>();
  for (const entry of rootEntries) {
    if (entry.isFile()) rootFiles.add(entry.name);
    if (entry.isDirectory() || entry.isSymbolicLink()) rootDirs.add(entry.name);
  }
  const instructions: DiscoveredConventionFile[] = [];
  for (const path of ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md']) {
    if (rootFiles.has(path)) instructions.push(convention(path, 'instructions', 'any'));
  }
  if (rootDirs.has('.github') && lstatSync(join(worktreeRoot, '.github/copilot-instructions.md'), { throwIfNoEntry: false })?.isFile()) {
    instructions.push(convention('.github/copilot-instructions.md', 'instructions', 'any'));
  }
  if (rootFiles.has('CONTRIBUTING.md')) {
    instructions.push(convention('CONTRIBUTING.md', 'contributing', 'any'));
  }

  const templates: string[] = [];
  for (const directory of ['', '.github', 'docs']) {
    if (directory !== '' && !rootDirs.has(directory)) continue;
    const entries = directory === '' ? rootEntries : readDirectory(join(worktreeRoot, directory));
    for (const entry of entries) {
      const path = directory ? `${directory}/${entry.name}` : entry.name;
      if (entry.isFile() && /^pull_request_template\.(?:md|markdown|txt)$/i.test(entry.name)) templates.push(path);
      if (entry.isDirectory() && /^pull_request_template$/i.test(entry.name)) {
        templates.push(...markdownFiles(worktreeRoot, path));
      }
    }
  }
  const rules = (['.agents', '.claude', '.cursor'] as const)
    .filter((dir) => rootDirs.has(dir))
    .flatMap((dir) => markdownFiles(worktreeRoot, `${dir}/rules`));

  return [
    ...instructions,
    ...templates.sort().map((path) => convention(path, 'pull-request-template', 'pre-pr')),
    ...rules.sort().map((path) => convention(path, 'rules', 'any')),
  ];
}

export function discoverRepoSkills(
  worktreeRoot: string,
  preloadedRootEntries?: readonly Dirent[],
  rootIsReal = false,
): readonly DiscoveredRepoSkill[] {
  let root: string;
  if (rootIsReal) {
    root = worktreeRoot;
  } else {
    try {
      root = realpathSync.native(worktreeRoot);
    } catch (error) {
      if (isRecord(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return [];
      throw error;
    }
  }
  const rootDirs = new Set(
    (preloadedRootEntries ?? readDirectory(root))
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => entry.name),
  );
  const sources: readonly DiscoveredRepoSkill['source'][] = ['claude', 'agents', 'cursor'];
  const skills: DiscoveredRepoSkill[] = [];
  for (const source of sources) {
    if (!rootDirs.has(`.${source}`)) continue;
    const directory = `.${source}/skills`;
    const names = readDirectory(join(root, directory))
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => entry.name)
      .sort();
    for (const name of names) {
      const path = `${directory}/${name}/SKILL.md`;
      if (repoFile(root, path) !== undefined) skills.push({ id: path, path, name, source, stage: 'any' });
    }
  }
  return skills;
}

function repoFile(root: string, path: string): string | undefined {
  const candidate = resolve(root, path);
  if (!isWithin(candidate, root)) return undefined;
  try {
    const real = realpathSync.native(candidate);
    return isWithin(real, root) && statSync(real).isFile() ? real : undefined;
  } catch (error) {
    if (isRecord(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'ELOOP')) return undefined;
    throw error;
  }
}

export function buildConventionSummary(
  worktreeRoot: string,
  conventions: readonly ConventionDefinition[] = discoverRepoConventions(worktreeRoot),
): string {
  if (conventions.length === 0) return '';
  const root = realpathSync.native(worktreeRoot);
  const sections: string[] = [];
  for (const { path } of conventions) {
    const file = isAbsolute(path) ? path : repoFile(root, path);
    if (file === undefined || !statSync(file, { throwIfNoEntry: false })?.isFile()) continue;
    const text = readFileSync(file, 'utf8').trim();
    if (text) sections.push(`## ${path}\n\n${text}`);
  }
  return sections.join('\n\n');
}

function convention(path: string, kind: DiscoveredConventionFile['kind'], stage: ConventionDefinition['stage']): DiscoveredConventionFile {
  return { id: path, path, kind, stage };
}

function markdownFiles(root: string, directory: string): readonly string[] {
  const files: string[] = [];
  for (const entry of readDirectory(join(root, directory))) {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) files.push(...markdownFiles(root, path));
    if (entry.isFile() && /\.(?:md|markdown|mdc|txt)$/i.test(entry.name)) files.push(path);
  }
  return files;
}

function readDirectory(path: string): readonly Dirent[] {
  try {
    return readdirSync(path, { withFileTypes: true });
  } catch (error) {
    if (isRecord(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return [];
    throw error;
  }
}

export function defaultExtensionsConfigPath(homeDir = homedir(), env = process.env): string {
  return join(env.XDG_CONFIG_HOME || join(homeDir, '.config'), 'svega', 'extensions.json');
}

export function loadExtensionsConfig(configPath = defaultExtensionsConfigPath()): ExtensionsConfig {
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return { version: 1, workflows: [], skills: [], conventions: [] };
    throw error;
  }
  if (!isRecord(data) || data.version !== 1) throw new Error(`Invalid extensions config version in ${configPath}`);
  return {
    version: 1,
    workflows: readDefinitions(data.workflows, isWorkflow, 'workflows'),
    skills: readDefinitions(data.skills, isSkill, 'skills'),
    conventions: readDefinitions(data.conventions, isConvention, 'conventions'),
  };
}

export function resolveRepoExtensions(
  worktreeRoot: string, config: ExtensionsConfig = loadExtensionsConfig(), repoRoot = worktreeRoot,
): ExtensionsConfig {
  const root = resolve(repoRoot);
  return {
    version: 1,
    workflows: resolveDefinitions(root, config.workflows),
    skills: resolveDefinitions(root, config.skills, discoverRepoSkills(worktreeRoot)),
    conventions: resolveDefinitions(root, config.conventions, discoverRepoConventions(worktreeRoot)),
  };
}

const scriptStages: ReadonlyArray<readonly [string, WorkflowHookDefinition['stage']]> = [
  ['lint', 'pre-pr'],
  ['typecheck', 'pre-pr'],
  ['format:check', 'pre-pr'],
  ['test', 'post-build'],
  ['check', 'pre-pr'],
];

const lockfiles: ReadonlyArray<readonly [string, PackageManager]> = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lockb', 'bun'],
  ['bun.lock', 'bun'],
  ['package-lock.json', 'npm'],
];

export function suggestRepoExtensions(worktreeRoot: string): WorkflowSuggestion {
  const root = resolve(worktreeRoot);
  const manifestPath = join(root, 'package.json');
  const hasManifest = statSync(manifestPath, { throwIfNoEntry: false })?.isFile() ?? false;
  const manifest = hasManifest ? readPackageManifest(manifestPath) : undefined;
  const packageManager = lockfiles.find(([file]) => statSync(join(root, file), { throwIfNoEntry: false })?.isFile())?.[1]
    ?? (hasManifest ? packageManagerFromManifest(manifest?.packageManager) : undefined);
  if (packageManager === undefined) return { worktreeRoot: root, workflows: [] };

  const scripts = manifest?.scripts;
  const workflows: WorkflowHookDefinition[] = [];
  if (isRecord(scripts)) {
    for (const [name, stage] of scriptStages) {
      const script = scripts[name];
      if (typeof script === 'string' && script.trim() !== '') {
        workflows.push({ id: name, command: `${packageManager} run ${name}`, stage, required: false, repoMatch: root });
      }
    }
  }
  return { worktreeRoot: root, packageManager, workflows };
}

export function applyWorkflowSuggestion(config: ExtensionsConfig, suggestion: WorkflowSuggestion): ExtensionsConfig {
  const existing = new Set(resolveDefinitions(suggestion.worktreeRoot, config.workflows).map(({ id }) => id));
  const workflows = [...config.workflows];
  for (const hook of suggestion.workflows) {
    if (existing.has(hook.id)) continue;
    existing.add(hook.id);
    workflows.push(hook);
  }
  return { ...config, workflows };
}

export function formatExtensionsText(extensions: ExtensionsConfig): string {
  return [
    'Workflow hooks',
    ...(extensions.workflows.length ? extensions.workflows.map(formatWorkflow) : ['  None']),
    'Skills',
    ...(extensions.skills.length ? extensions.skills.map(({ stage, path }) => `  [${stage}] ${path}`) : ['  None']),
    'Conventions',
    ...(extensions.conventions.length ? extensions.conventions.map(({ stage, path }) => `  [${stage}] ${path}`) : ['  None']),
  ].join('\n');
}

export function formatWorkflowSuggestionText(suggestion: WorkflowSuggestion): string {
  if (suggestion.workflows.length === 0) return 'No workflow hooks suggested.';
  const manager = suggestion.packageManager === undefined ? '' : ` (${suggestion.packageManager})`;
  return [`Suggested workflow hooks${manager}`, ...suggestion.workflows.map(formatWorkflow)].join('\n');
}

function formatWorkflow({ stage, id, command, required }: WorkflowHookDefinition): string {
  return `  [${stage}] ${id} (${required ? 'required' : 'optional'}) ${command}`;
}

function readPackageManifest(path: string): Record<string, unknown> | undefined {
  try {
    const manifest: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return isRecord(manifest) ? manifest : undefined;
  } catch (error) {
    if (error instanceof SyntaxError || (isRecord(error) && error.code === 'ENOENT')) return undefined;
    throw error;
  }
}

function packageManagerFromManifest(field: unknown): PackageManager {
  const manager = typeof field === 'string' ? field.split('@', 1)[0] : undefined;
  return manager === 'pnpm' || manager === 'yarn' || manager === 'bun' ? manager : 'npm';
}

function resolveDefinitions<T extends { readonly id: string; readonly repoMatch?: string }>(
  root: string,
  configured: readonly T[],
  discovered: readonly T[] = [],
): readonly T[] {
  const definitions = new Map(discovered.map((entry) => [entry.id, entry]));
  for (const entry of configured) {
    if (entry.repoMatch === undefined) definitions.set(entry.id, entry);
  }
  for (const entry of configured) {
    if (entry.repoMatch !== undefined && matchesRepo(root, entry.repoMatch)) definitions.set(entry.id, entry);
  }
  return [...definitions.values()];
}

function matchesRepo(root: string, pattern: string): boolean {
  if (isAbsolute(pattern)) return root === resolve(pattern);
  const glob = pattern.replace(/[|\\{}()[\]^$+.]/g, '\\$&').replace(/\*+/g, '.*').replaceAll('?', '.');
  return new RegExp(`^${glob}$`).test(basename(root));
}

function readDefinitions<T>(value: unknown, isDefinition: (entry: unknown) => entry is T, field: string): readonly T[] {
  if (value === undefined) return [];
  if (Array.isArray(value) && value.every(isDefinition)) return value;
  throw new Error(`Invalid extensions config field ${field}`);
}

function isWorkflow(value: unknown): value is WorkflowHookDefinition {
  return hasDefinitionFields(value) && typeof value.command === 'string' && typeof value.required === 'boolean'
    && (value.stage === 'pre-build' || value.stage === 'post-build' || value.stage === 'pre-pr');
}

function isSkill(value: unknown): value is SkillExtensionDefinition {
  return hasDefinitionFields(value) && typeof value.path === 'string'
    && (value.required === undefined || typeof value.required === 'boolean')
    && (value.stage === 'pre-build' || value.stage === 'post-build' || value.stage === 'pre-pr'
      || value.stage === 'scout' || value.stage === 'any');
}

function isConvention(value: unknown): value is ConventionDefinition {
  return hasDefinitionFields(value) && typeof value.path === 'string'
    && (value.stage === 'pre-build' || value.stage === 'pre-pr' || value.stage === 'any');
}

function hasDefinitionFields(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && typeof value.id === 'string'
    && (value.description === undefined || typeof value.description === 'string')
    && (value.repoMatch === undefined || typeof value.repoMatch === 'string');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function saveExtensionsConfig(
  config: ExtensionsConfig,
  configPath: string,
  options: { readonly forbidInsideDir?: string } = {},
): void {
  const requested = resolve(configPath);
  const forbidden = options.forbidInsideDir === undefined ? undefined : resolve(options.forbidInsideDir);
  assertOutsideWorktree(requested, forbidden);
  const destination = resolveForWrite(requested);
  assertOutsideWorktree(destination, forbidden === undefined ? undefined : resolveForWrite(forbidden));

  const data = `${JSON.stringify(config, null, 2)}\n`;
  const parent = dirname(destination);
  mkdirSync(parent, { recursive: true });
  const temporary = mkdtempSync(join(parent, '.svega-extensions-'));
  try {
    const staged = join(temporary, 'extensions.json');
    writeFileSync(staged, data, { flag: 'wx', mode: 0o600 });
    renameSync(staged, destination);
  } finally {
    rmSync(temporary, { force: true, recursive: true });
  }
}

function assertOutsideWorktree(path: string, forbidden: string | undefined): void {
  if ((forbidden !== undefined && isWithin(path, forbidden)) || hasGitAncestor(path)) {
    throw new Error(`Cannot save extensions config inside a target worktree: ${path}`);
  }
}

function isWithin(path: string, directory: string): boolean {
  const suffix = relative(directory, path);
  return !isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith(`..${sep}`);
}

function hasGitAncestor(path: string): boolean {
  let current = path;
  while (true) {
    if (existsSync(join(current, '.git'))) return true;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

function resolveForWrite(path: string, links = new Set<string>()): string {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry?.isSymbolicLink()) {
    if (links.has(path)) throw new Error(`Cannot resolve a symbolic link cycle: ${path}`);
    links.add(path);
    return resolveForWrite(resolve(dirname(path), readlinkSync(path)), links);
  }
  if (entry !== undefined) return realpathSync.native(path);
  return join(resolveForWrite(dirname(path), links), basename(path));
}
