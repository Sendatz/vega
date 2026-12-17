import { execFile } from 'node:child_process';
import { existsSync, globSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { lstat, readFile, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { delimiter, dirname, join, normalize, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import ts from 'typescript';
import { ensureDir, readJsonIfExists, resolveCacheRoot, writeJsonAtomic } from '../core/cache.js';
import { parseDepcruiseJson, parseTscOutput } from '../core/finding-parsers.js';
import { execGit } from '../core/git.js';
import { dependencyCruiserConfigs, detectPackageManager, isInferredWorkspaceRoots } from '../core/stack-detector.js';
import { isJsSyntaxFile, typecheckConfigPaths, workspaceDirectories } from '../core/typecheck-config.js';
import type { CheckSkip, GateFinding, LineRange, RawCheckOutput, StaticCheckOptions, TestRunOptions, TestRunResult, TrustStatus } from '../types.js';
import { isInside, scratchDirectory, withoutReceiptSigningKeys } from './generic.js';
import { classifyTestExecution } from './test-evidence.js';

export const MISSION_PROCESS_LIMITS = { timeout: 1_800_000, maxBuffer: 4 * 1024 * 1024 } as const;
const runFile = promisify(execFile);
const requireSvega = createRequire(import.meta.url);
export { dependencyCruiserConfigs };
type TsJsCheckOptions = StaticCheckOptions & { readonly trustStatus?: TrustStatus };

function resolveEntrypoint(require: NodeJS.Require, entrypoint: string): string | undefined {
  try {
    return require.resolve(entrypoint);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error
      && (error.code === 'MODULE_NOT_FOUND' || error.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED'))) throw error;
    if (error.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED') {
      for (const directory of require.resolve.paths(entrypoint) ?? []) {
        const path = join(directory, entrypoint);
        if (statSync(path, { throwIfNoEntry: false })?.isFile()) return require.resolve(path);
      }
    }
    return undefined;
  }
}

function resolveDepcruise(require: NodeJS.Require): string | undefined {
  for (const directory of require.resolve.paths('dependency-cruiser') ?? []) {
    for (const name of ['dependency-cruise.mjs', 'dependency-cruiser.mjs']) {
      const path = join(directory, 'dependency-cruiser', 'bin', name);
      if (statSync(path, { throwIfNoEntry: false })?.isFile()) return require.resolve(path);
    }
  }
  return undefined;
}

function isIgnoredPath(path: string): boolean {
  return path.split(sep).some((name) => name === '.git' || name === 'node_modules');
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function displayCommand(executable: string, args: readonly string[]): string {
  return [executable, ...args].map((part) => /^[\w./:-]+$/.test(part)
    ? part : "'" + part.replaceAll("'", "'\\''") + "'").join(' ');
}

interface CommandOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly error?: string;
}

async function executeFile(
  executable: string, args: readonly string[], cwd: string, env?: NodeJS.ProcessEnv, windowsVerbatimArguments = false,
  limits?: typeof MISSION_PROCESS_LIMITS,
): Promise<CommandOutput> {
  try {
    const output = await runFile(executable, [...args], {
      cwd, env: withoutReceiptSigningKeys(env ?? process.env), windowsVerbatimArguments,
      ...(limits === undefined ? { maxBuffer: 16 * 1024 * 1024 } : { ...limits, killSignal: 'SIGKILL' as const }),
    });
    return { ...output, exitCode: 0 };
  } catch (error) {
    if (isRecord(error)) {
      const { stdout, stderr, code } = error;
      const output = {
        stdout: typeof stdout === 'string' ? stdout : '',
        stderr: typeof stderr === 'string' ? stderr : '',
      };
      if (typeof code === 'number') return { ...output, exitCode: code };
      return { ...output, exitCode: 1, error: messageOf(error) };
    }
    return { stdout: '', stderr: '', exitCode: 1, error: messageOf(error) };
  }
}

function executePackageManager(
  executable: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv,
  windowsVerbatimArguments = false, limits?: typeof MISSION_PROCESS_LIMITS,
) {
  if (process.platform !== 'win32') return executeFile(executable, args, cwd, env, windowsVerbatimArguments, limits);
  const extensions = (windowsEnvironmentValue(env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').toLowerCase().split(delimiter)
    .filter((extension) => ['.com', '.exe', '.bat', '.cmd'].includes(extension));
  const launcher = (windowsEnvironmentValue(env, 'PATH') ?? '').split(delimiter).filter(Boolean)
    .flatMap((directory) => extensions.map((extension) => resolve(cwd, directory.replace(/^"|"$/g, ''), executable + extension)))
    .find((path) => statSync(path, { throwIfNoEntry: false })?.isFile()) ?? executable;
  if (!/\.(cmd|bat)$/i.test(launcher)) return executeFile(launcher, args, cwd, env, windowsVerbatimArguments, limits);

  const values = [launcher, ...args];
  if (values.some((value) => /["\r\n\0]/.test(value))) throw new Error('Invalid Windows package manager path or argument.');
  const names = values.map((_, index) => `SVEGA_PACKAGE_MANAGER_ARG_${index}`);
  // Expand quoted values once in cmd.exe, with delayed expansion disabled.
  const command = '"' + names.map((name) => `"%${name}%"`).join(' ') + '"';
  const batchEnv = { ...env, ...Object.fromEntries(names.map((name, index) => [name, values[index]])) };
  return executeFile(windowsEnvironmentValue(env, 'ComSpec') ?? 'cmd.exe', ['/d', '/v:off', '/s', '/c', command], cwd, batchEnv, true, limits);
}

function windowsEnvironmentValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (Object.hasOwn(env, name)) return env[name];
  const normalizedName = name.toLowerCase();
  return Object.entries(env).find(([key, value]) => key.toLowerCase() === normalizedName && value !== undefined)?.[1];
}

function findingPath(root: string, file: string): string {
  return relative(root, resolve(root, file)).split(sep).join('/');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasDepcruiseReport(output: string): boolean {
  try {
    const report: unknown = JSON.parse(output);
    return isRecord(report) && (Array.isArray(report.modules)
      || (isRecord(report.summary) && Array.isArray(report.summary.violations)));
  } catch {
    return false;
  }
}

const vueExtensions: readonly ts.FileExtensionInfo[] = [
  { extension: '.vue', isMixedContent: true, scriptKind: ts.ScriptKind.Deferred },
];

function readTsConfig(config: string, extensions?: readonly ts.FileExtensionInfo[]): ts.ParsedCommandLine {
  let readError: ts.Diagnostic | undefined;
  const parsed = ts.getParsedCommandLineOfConfigFile(config, undefined, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => { readError = diagnostic; },
  }, undefined, undefined, extensions);
  if (parsed !== undefined) return parsed;
  throw new Error(readError === undefined ? `Unable to read ${config}.`
    : ts.flattenDiagnosticMessageText(readError.messageText, '\n'));
}

function typecheckProjects(root: string, workspaces: readonly string[], vue: boolean) {
  const configurations = new Set(typecheckConfigPaths(root, workspaces, vue));
  const projects: { config: string; parsed: ts.ParsedCommandLine }[] = [];
  const canonicalRoot = realpathSync(root);
  for (const config of configurations) {
    if (!isInside(canonicalRoot, realpathSync(config))) throw new Error(`TypeScript config must be inside the target: ${config}`);
    const parsed = readTsConfig(config, vue ? vueExtensions : undefined);
    for (const reference of parsed.projectReferences ?? []) {
      configurations.add(ts.resolveProjectReferencePath(reference));
    }
    if (parsed.fileNames.length > 0 || !parsed.projectReferences?.length || parsed.errors.length > 0) {
      projects.push({ config, parsed });
    }
  }
  return projects;
}

function declaresTypeScript6OrNewer(configDir: string, root: string): boolean {
  let current = resolve(configDir);
  const boundary = resolve(root);
  while (isInside(boundary, current)) {
    const manifestPath = join(current, 'package.json');
    if (statSync(manifestPath, { throwIfNoEntry: false })?.isFile()) {
      try {
        const manifest: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
        if (isRecord(manifest)) {
          for (const field of ['dependencies', 'devDependencies', 'peerDependencies'] as const) {
            const group = manifest[field];
            if (isRecord(group) && typeof group.typescript === 'string') {
              const range = group.typescript.trim();
              if (/^(?:[~^>=]*\s*)?(?:[6-9]|\d{2,})(?:$|[.\sxX*])/.test(range)) return true;
              if (range.length > 0) return false;
            }
          }
        }
      } catch {
        return false;
      }
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return false;
}

async function writeTypecheckConfig(
  config: string, parsed: ts.ParsedCommandLine, scratch: string, legacyCompat: boolean,
): Promise<string> {
  const temporary = join(scratch, 'tsconfig.json');
  const typeRoots = ts.getEffectiveTypeRoots(parsed.options, { getCurrentDirectory: () => dirname(config) });
  await writeJsonAtomic(temporary, {
    extends: config,
    files: parsed.fileNames,
    include: [],
    exclude: [],
    references: parsed.projectReferences?.map((reference) => ({ path: ts.resolveProjectReferencePath(reference) })),
    compilerOptions: {
      noEmit: true,
      ...(parsed.options.generateTrace ? { generateTrace: null } : {}),
      ...(parsed.options.composite && parsed.options.rootDir === undefined ? { rootDir: dirname(config) } : {}),
      ...(legacyCompat && parsed.options.types === undefined ? { types: ['*'] } : {}),
      ...(legacyCompat && parsed.options.ignoreDeprecations === undefined ? { ignoreDeprecations: '6.0' } : {}),
      typeRoots,
      ...(parsed.options.incremental || parsed.options.composite || parsed.options.tsBuildInfoFile !== undefined
        ? { tsBuildInfoFile: join(scratch, 'tsconfig.tsbuildinfo') } : {}),
    },
  });
  return temporary;
}

export async function runTsJsTypecheck(options: TsJsCheckOptions): Promise<RawCheckOutput> {
  const start = performance.now();
  const findings: GateFinding[] = [];
  const commands: string[] = [];
  const errors: string[] = [];
  let tool: 'tsc' | 'vue-tsc' = 'tsc';
  let skip: CheckSkip | undefined;
  try {
    const root = await realpath(options.profile.worktreeRoot);
    const vueCompiler = options.profile.stack === 'vue'
      ? resolveEntrypoint(createRequire(join(root, 'package.json')), 'vue-tsc/bin/vue-tsc.js') : undefined;
    if (vueCompiler !== undefined) {
      tool = 'vue-tsc';
      if (options.trustStatus !== 'trusted') {
        throw new Error('vue-tsc requires repository trust. Review the repository and run svega trust approve.');
      }
    }
    const vue = vueCompiler !== undefined;
    const projects = typecheckProjects(root, options.profile.workspaceRoots, vue);
    if (projects.length === 0) {
      skip = {
        kind: 'no-input',
        reason: vue
          ? 'no tsconfig.app.json, tsconfig.json, or jsconfig.json at the repository or workspace roots, 0 files checked'
          : 'no tsconfig.json or jsconfig.json at the repository or workspace roots, 0 files checked',
      };
    } else {
      const scratch = await scratchDirectory(root, options.cachePaths.worktreeDir, 'typecheck-');
      try {
        for (const [index, { config, parsed }] of projects.entries()) {
          const targetCompiler = vueCompiler === undefined && options.trustStatus === 'trusted'
            ? resolveEntrypoint(createRequire(join(dirname(config), 'package.json')), 'typescript/bin/tsc') : undefined;
          const compiler = vueCompiler ?? targetCompiler ?? requireSvega.resolve('typescript/bin/tsc');
          const usingBundledCompiler = vueCompiler === undefined && targetCompiler === undefined;
          const legacyCompat = usingBundledCompiler && !declaresTypeScript6OrNewer(dirname(config), root);
          const temporary = await writeTypecheckConfig(config, parsed, join(scratch, String(index)), legacyCompat);
          const args = [compiler, '--project', temporary, '--pretty', 'false'];
          commands.push(displayCommand(process.execPath, args));
          const output = await executeFile(process.execPath, args, root);
          const diagnostics = parseTscOutput([output.stdout, output.stderr].join('\n'), root, tool);
          findings.push(...diagnostics);
          if (output.error !== undefined) {
            errors.push(output.error);
          } else if (output.exitCode !== 0 && diagnostics.length === 0) {
            errors.push(`${tool} exited with code ${output.exitCode}. ${(output.stderr || output.stdout).trim()}`.trim());
          }
        }
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    }
  } catch (cause) {
    errors.push(messageOf(cause));
  }
  return {
    tool, mode: 'diff-files', durationMs: performance.now() - start, findings,
    command: commands.join(' && ') || `${tool} --noEmit`,
    ...(errors.length === 0 ? {} : { error: errors.join('\n') }),
    ...(errors.length === 0 && skip !== undefined ? { skip } : {}),
  };
}

export async function runTsJsDepcruise(options: TsJsCheckOptions): Promise<RawCheckOutput | undefined> {
  const start = performance.now();
  const root = resolve(options.profile.worktreeRoot);
  let command = 'depcruise';
  let findings: GateFinding[] = [];
  let error: string | undefined;
  try {
    const config = dependencyCruiserConfigs.find((name) =>
      statSync(join(root, name), { throwIfNoEntry: false })?.isFile());
    if (config === undefined) return undefined;
    if (options.trustStatus !== 'trusted') {
      throw new Error(`${config} requires repository trust. Review the repository and run svega trust approve.`);
    }
    const requireTarget = createRequire(join(root, 'package.json'));
    const depcruise = resolveDepcruise(requireTarget) ?? resolveDepcruise(requireSvega);
    if (depcruise === undefined) throw new Error('dependency-cruiser was not found.');
    const targets = workspaceDirectories(root, [...options.profile.workspaceRoots, 'src']);
    const args = [depcruise, '--config', config, '--output-type', 'json', '--no-cache', '--',
      ...(targets.length === 0 ? ['.'] : targets.map((target) => findingPath(root, target) || '.'))];
    command = displayCommand(process.execPath, args);
    const output = await executeFile(process.execPath, args, root);
    findings = parseDepcruiseJson(output.stdout, root);
    error = output.error;
    if (error === undefined && findings.length === 0 && (output.exitCode !== 0 || !hasDepcruiseReport(output.stdout))) {
      error = `dependency-cruiser did not produce a usable report (exit ${output.exitCode}). ${output.stderr.trim()}`.trim();
    }
  } catch (cause) {
    error = messageOf(cause);
  }
  return {
    tool: 'depcruise', mode: 'baseline-fingerprint', durationMs: performance.now() - start, findings, command,
    ...(error === undefined ? {} : { error }),
  };
}

function globFiles(directory: string): string[] {
  return globSync('**/*', { cwd: directory, exclude: isIgnoredPath })
    .filter((entry) => !isIgnoredPath(entry)).map((entry) => join(directory, entry));
}

async function gitFiles(directory: string): Promise<string[]> {
  const listing = await execGit(directory, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']);
  const canonicalDirectory = realpathSync(directory);
  const files: string[] = [];
  for (const entry of listing.split('\0').filter((name) => name !== '' && !isIgnoredPath(normalize(name)))) {
    const path = join(directory, entry);
    const submodule = !entry.endsWith('/') && hasDirectParent(directory, canonicalDirectory, path)
      && lstatSync(path, { throwIfNoEntry: false })?.isDirectory();
    if (submodule && existsSync(join(path, '.git'))) files.push(...await gitFiles(path));
    else files.push(path);
  }
  return files;
}

function hasDirectParent(root: string, canonicalRoot: string, path: string): boolean {
  const parent = dirname(path);
  return existsSync(parent) && statSync(parent).isDirectory()
    && realpathSync(parent) === join(canonicalRoot, relative(root, parent));
}

async function projectFiles(root: string): Promise<string[]> {
  const files = existsSync(join(root, '.git')) ? await gitFiles(root) : globFiles(root);
  const canonicalRoot = realpathSync(root);
  return files.filter((path) => hasDirectParent(root, canonicalRoot, path));
}

async function policyFiles(root: string, workspaceRoots: readonly string[], files?: readonly string[]): Promise<string[]> {
  const candidates = files ?? (isInferredWorkspaceRoots(root, workspaceRoots)
    ? await projectFiles(root)
    : workspaceDirectories(root, workspaceRoots).flatMap(globFiles));
  const paths = candidates.map((entry) => resolve(root, entry))
    .filter((path) => isInside(root, path) && /\.(?:ts|tsx|mts|cts)$/.test(path));
  return [...new Set(paths)].sort();
}

function auditTypeScript(
  file: string, source: string, strict: boolean, changedLines: readonly LineRange[],
): GateFinding[] {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
  const findings: GateFinding[] = [];
  const lineOf = (position: number) => parsed.getLineAndCharacterOfPosition(position).line;
  function assertionPosition(node: ts.NonNullExpression): number {
    const postfix = node.getEnd() - 1;
    const changed = (line: number) => changedLines.some(({ start, end }) => line + 1 >= start && line + 1 <= end);
    if (!strict || changed(lineOf(postfix))) return postfix;
    const start = node.getStart(parsed);
    for (let line = lineOf(start); line < lineOf(postfix); line += 1) {
      if (changed(line)) return Math.max(start, parsed.getPositionOfLineAndCharacter(line, 0));
    }
    return postfix;
  }
  function visit(node: ts.Node): void {
    const rule = strict && node.kind === ts.SyntaxKind.AnyKeyword ? {
      ruleId: 'ts/no-explicit-any', message: 'Use a specific type or narrow unknown.',
    } : ts.isNonNullExpression(node) ? {
      ruleId: 'ts/no-non-null-assertion', message: 'Check for null or undefined before using this value.',
    } : undefined;
    if (rule !== undefined) {
      const position = ts.isNonNullExpression(node) ? assertionPosition(node) : node.getStart(parsed);
      const { line, character } = parsed.getLineAndCharacterOfPosition(position);
      findings.push({ tool: 'policy', ...rule, file, line: line + 1, column: character + 1, severity: 'error' });
    }
    ts.forEachChild(node, visit);
  }
  visit(parsed);
  return findings;
}

export async function runTsJsPolicyAudit(options: StaticCheckOptions): Promise<RawCheckOutput> {
  const start = performance.now();
  const preset = options.policy?.policyPreset ?? options.profile.policyPreset;
  const command = 'svega TypeScript policy audit';
  if (preset === 'off') {
    return {
      tool: 'policy', mode: 'baseline-fingerprint', durationMs: 0, findings: [], command,
      skip: { kind: 'disabled', reason: 'policy preset is off' },
    };
  }
  const strict = preset === 'strict';
  const root = resolve(options.profile.worktreeRoot);
  const findings: GateFinding[] = [];
  let error: string | undefined;
  try {
    const canonicalRoot = await realpath(root);
    for (const path of await policyFiles(root, options.profile.workspaceRoots, options.targetFiles)) {
      try {
        if (!(await lstat(path)).isFile() || !isInside(canonicalRoot, await realpath(path))) continue;
        const file = findingPath(root, path);
        const changedLines = options.profile.scope.changedLines.get(file) ?? [];
        findings.push(...auditTypeScript(file, await readFile(path, 'utf8'), strict, changedLines));
      } catch (cause) {
        if (!isMissing(cause)) throw cause;
      }
    }
  } catch (cause) {
    error = messageOf(cause);
  }
  return {
    tool: 'policy', mode: strict ? 'diff-lines' : 'baseline-fingerprint',
    durationMs: performance.now() - start, findings, command,
    ...(error === undefined ? {} : { error }),
  };
}

export async function runTsJsStaticChecks(options: TsJsCheckOptions): Promise<readonly RawCheckOutput[]> {
  const [typecheck, policy, dependencies] = await Promise.all([
    runTsJsTypecheck(options),
    runTsJsPolicyAudit(options),
    runTsJsDepcruise(options),
  ]);
  return dependencies === undefined ? [typecheck, policy] : [typecheck, policy, dependencies];
}

function parseNodeCheckError(stderr: string): { readonly line: number; readonly message: string } {
  const lines = stderr.split(/\r?\n/).map((entry) => entry.trim()).filter(Boolean);
  const location = /:(\d+)$/.exec(lines[0] ?? '');
  const line = location?.[1] === undefined ? 1 : Math.max(1, Number.parseInt(location[1], 10) || 1);
  const syntaxLine = lines.find((entry) => /^SyntaxError:/i.test(entry));
  const message = syntaxLine ?? lines.at(-1) ?? 'JavaScript syntax error';
  return { line, message };
}

export async function runGenericJsSyntaxCheck(options: StaticCheckOptions): Promise<RawCheckOutput> {
  const start = performance.now();
  const root = resolve(options.profile.worktreeRoot);
  const candidates = options.targetFiles ?? options.profile.scope.changedFiles;
  const findings: GateFinding[] = [];
  const commands: string[] = [];
  const errors: string[] = [];
  let checked = 0;
  try {
    const canonicalRoot = await realpath(root);
    const paths = [...new Set(
      candidates.map((entry) => resolve(root, entry)).filter((path) => isInside(root, path) && isJsSyntaxFile(path)),
    )].sort();
    for (const path of paths) {
      try {
        if (!(await lstat(path)).isFile() || !isInside(canonicalRoot, await realpath(path))) continue;
      } catch (cause) {
        if (isMissing(cause)) continue;
        throw cause;
      }
      checked++;
      const args = ['--check', path];
      commands.push(displayCommand(process.execPath, args));
      const output = await executeFile(process.execPath, args, root);
      if (output.error !== undefined) {
        errors.push(output.error);
      } else if (output.exitCode !== 0) {
        const { line, message } = parseNodeCheckError(output.stderr || output.stdout);
        findings.push({
          tool: 'js-syntax', ruleId: 'js/syntax', file: findingPath(root, path), line, severity: 'error', message,
        });
      }
    }
  } catch (cause) {
    errors.push(messageOf(cause));
  }
  if (checked === 0 && errors.length === 0) {
    return {
      tool: 'js-syntax', mode: 'diff-files', durationMs: performance.now() - start, findings: [],
      command: 'node --check',
      skip: { kind: 'no-input', reason: 'no changed JS files to syntax-check' },
    };
  }
  return {
    tool: 'js-syntax', mode: 'diff-files', durationMs: performance.now() - start, findings,
    command: commands.join(' && ') || 'node --check',
    ...(errors.length === 0 ? {} : { error: errors.join('\n') }),
  };
}

interface TestCommand {
  readonly tool: TestRunResult['tool'];
  readonly executable: string;
  readonly args: readonly string[];
}

async function tsJsTestCommand(options: TestRunOptions, root: string): Promise<TestCommand> {
  if (options.isolated) throw new Error(`No isolated command for mode "${options.mode}".`);
  const file = options.file === undefined ? [] : [resolve(root, options.file)];
  const requireTarget = createRequire(join(root, 'package.json'));
  const vitest = resolveEntrypoint(requireTarget, 'vitest/vitest.mjs');
  if (vitest !== undefined) return { tool: 'vitest', executable: process.execPath, args: [vitest, 'run', '--no-cache', ...file] };
  const jest = resolveEntrypoint(requireTarget, 'jest/bin/jest.js');
  if (jest !== undefined) {
    const args = file.length === 0 ? ['--no-cache'] : ['--no-cache', '--runTestsByPath', ...file];
    return { tool: 'jest', executable: process.execPath, args: [jest, ...args] };
  }
  const manifest = await readJsonIfExists(join(root, 'package.json'));
  if (isRecord(manifest) && isRecord(manifest.scripts) && typeof manifest.scripts.test === 'string'
    && manifest.scripts.test.trim()) {
    const manager = options.packageManager ?? detectPackageManager(root) ?? 'npm';
    const args = ['test', ...(manager === 'npm' && file.length > 0 ? ['--'] : []), ...file];
    return { tool: 'generic-test', executable: manager, args };
  }
  return { tool: 'node-test', executable: process.execPath, args: ['--test', ...file] };
}

export async function previewTsJsTestCommand(options: TestRunOptions): Promise<string> {
  const { executable, args } = await tsJsTestCommand(options, resolve(options.worktreeRoot));
  return displayCommand(executable, args);
}

export async function runTsJsTest(
  options: TestRunOptions, environment: NodeJS.ProcessEnv = process.env, limits?: typeof MISSION_PROCESS_LIMITS,
): Promise<TestRunResult> {
  const { mode } = options;
  const start = performance.now();
  const root = resolve(options.worktreeRoot);
  let tool: TestRunResult['tool'] = 'generic-test';
  let command = '';
  try {
    const resolved = await tsJsTestCommand(options, root);
    tool = resolved.tool;
    command = displayCommand(resolved.executable, resolved.args);
    const scratch = await scratchDirectory(root, options.cacheRoot ?? resolveCacheRoot(), 'test-');
    try {
      const temporary = join(scratch, 'tmp');
      const cache = join(scratch, 'cache');
      await Promise.all([ensureDir(temporary), ensureDir(cache)]);
      const env = {
        ...environment,
        NODE_TEST_CONTEXT: undefined,
        TMPDIR: temporary,
        TMP: temporary,
        TEMP: temporary,
        XDG_CACHE_HOME: cache,
        npm_config_cache: cache,
        YARN_CACHE_FOLDER: cache,
        BUN_INSTALL_CACHE_DIR: cache,
      };
      const execute = tool === 'generic-test' ? executePackageManager : executeFile;
      const output = await execute(resolved.executable, resolved.args, root, env, false, limits);
      return {
        tool, mode, command, durationMs: performance.now() - start, exitCode: output.exitCode,
        status: output.error !== undefined ? 'error' : output.exitCode === 0 ? 'pass' : 'fail',
        stdout: output.stdout, stderr: output.error === undefined ? output.stderr : output.error,
        execution: classifyTestExecution({
          exitCode: output.exitCode, stdout: output.stdout, stderr: output.stderr,
          workspace: { cwd: root, root },
          ...(output.error !== undefined ? { startupFailure: output.error } : {}),
        }),
      };
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  } catch (cause) {
    return {
      tool, mode, command, durationMs: performance.now() - start, exitCode: 1,
      status: 'error', stdout: '', stderr: messageOf(cause), execution: { status: 'not-run' },
    };
  }
}
