import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, globSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { lstat, readFile, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { delimiter, dirname, join, normalize, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { Script } from 'node:vm';
import type ts from 'typescript';
import { ensureDir, readJsonIfExists, resolveCacheRoot, writeJsonAtomic } from '../core/cache.js';
import { parseFindings, parseTscOutput } from '../core/finding-parsers.js';
import { execGit, tryListWorktreeFilesFast } from '../core/git.js';
import { ambientEnv } from '../core/signing-env.js';
import { dependencyCruiserConfigs, detectPackageManager, isInferredWorkspaceRoots } from '../core/stack-detector.js';
import { isJsSyntaxFile, typecheckConfigPaths, workspaceDirectories } from '../core/typecheck-config.js';
import type { CheckSkip, GateFinding, LineRange, RawCheckOutput, StaticCheckOptions, TestRunOptions, TestRunResult, TrustStatus } from '../types.js';
import { isInside, scratchDirectory, withoutReceiptSigningKeys, type GenericCommandExecutor } from './generic.js';
import { classifyTestExecution } from './test-evidence.js';
import { runObservedNodeTestPlan } from './test-budget-node.js';
import { evaluateOpaqueCommandBudgetBoundary } from './test-plan.js';

export const MISSION_PROCESS_LIMITS = { timeout: 1_800_000, maxBuffer: 4 * 1024 * 1024 } as const;
const runFile = promisify(execFile);
const requireSvega = createRequire(import.meta.url);
export { dependencyCruiserConfigs };
type TsJsCheckOptions = StaticCheckOptions & {
  readonly trustStatus?: TrustStatus;
  readonly executor?: GenericCommandExecutor;
  readonly workspaceRootsInferred?: boolean;
};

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
  limits?: typeof MISSION_PROCESS_LIMITS, executor?: GenericCommandExecutor,
): Promise<CommandOutput> {
  if (executor !== undefined) {
    try {
      const res = await executor(executable, args, {
        cwd,
        env: withoutReceiptSigningKeys(env ?? ambientEnv()),
        timeoutMs: limits?.timeout ?? 0,
      });
      const stdout = typeof res.stdout === 'string' ? res.stdout : res.stdout.toString('utf8');
      const stderr = typeof res.stderr === 'string' ? res.stderr : res.stderr.toString('utf8');
      if (res.timedOut === true) {
        return { stdout, stderr: '', exitCode: res.exitCode || 1, error: ['command timed out', stderr].filter(Boolean).join('\n') };
      }
      if (res.exitCode === null ||(res.exitCode === 127 && stderr.startsWith(`spawn ${executable} ENOENT`))) {
        return { stdout, stderr: '', exitCode: 1, error: stderr || `spawn ${executable} ENOENT` };
      }
      return { stdout, stderr, exitCode: res.exitCode };
    } catch (error) {
      return { stdout: '', stderr: '', exitCode: 1, error: messageOf(error) };
    }
  }
  try {
    const output = await runFile(executable, [...args], {
      cwd, env: withoutReceiptSigningKeys(env ?? ambientEnv()), windowsVerbatimArguments,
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
  windowsVerbatimArguments = false, limits?: typeof MISSION_PROCESS_LIMITS, executor?: GenericCommandExecutor,
) {
  if (process.platform !== 'win32') return executeFile(executable, args, cwd, env, windowsVerbatimArguments, limits, executor);
  const extensions = (windowsEnvironmentValue(env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').toLowerCase().split(delimiter)
    .filter((extension) => ['.com', '.exe', '.bat', '.cmd'].includes(extension));
  const launcher = (windowsEnvironmentValue(env, 'PATH') ?? '').split(delimiter).filter(Boolean)
    .flatMap((directory) => extensions.map((extension) => resolve(cwd, directory.replace(/^"|"$/g, ''), executable + extension)))
    .find((path) => statSync(path, { throwIfNoEntry: false })?.isFile()) ?? executable;
  if (!/\.(cmd|bat)$/i.test(launcher)) return executeFile(launcher, args, cwd, env, windowsVerbatimArguments, limits, executor);

  const values = [launcher, ...args];
  if (values.some((value) => /["\r\n\0]/.test(value))) throw new Error('Invalid Windows package manager path or argument.');
  const names = values.map((_, index) => `SVEGA_PACKAGE_MANAGER_ARG_${index}`);
  // Expand quoted values once in cmd.exe, with delayed expansion disabled.
  const command = '"' + names.map((name) => `"%${name}%"`).join(' ') + '"';
  const batchEnv = { ...env, ...Object.fromEntries(names.map((name, index) => [name, values[index]])) };
  return executeFile(windowsEnvironmentValue(env, 'ComSpec') || process.env.ComSpec || 'cmd.exe', ['/d', '/v:off', '/s', '/c', command], cwd, batchEnv, true, limits, executor);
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

type TypeScriptCompiler = typeof ts;
let cachedTs: TypeScriptCompiler | undefined;
async function loadTypeScript(): Promise<TypeScriptCompiler> {
  cachedTs ??= (await import('typescript')).default;
  return cachedTs;
}

function vueExtensions(tsCompiler: TypeScriptCompiler): readonly ts.FileExtensionInfo[] {
  return [{ extension: '.vue', isMixedContent: true, scriptKind: tsCompiler.ScriptKind.Deferred }];
}

function readTsConfig(tsCompiler: TypeScriptCompiler, config: string, extensions?: readonly ts.FileExtensionInfo[]): ts.ParsedCommandLine {
  let readError: ts.Diagnostic | undefined;
  const parsed = tsCompiler.getParsedCommandLineOfConfigFile(config, undefined, {
    ...tsCompiler.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => { readError = diagnostic; },
  }, undefined, undefined, extensions);
  if (parsed !== undefined) return parsed;
  throw new Error(readError === undefined ? `Unable to read ${config}.`
    : tsCompiler.flattenDiagnosticMessageText(readError.messageText, '\n'));
}

async function typecheckProjects(root: string, workspaces: readonly string[], vue: boolean) {
  const initialConfigs = typecheckConfigPaths(root, workspaces, vue);
  if (initialConfigs.length === 0) return { projects: [] as { config: string; parsed: ts.ParsedCommandLine }[], tsCompiler: undefined };
  const tsCompiler = await loadTypeScript();
  const configurations = new Set(initialConfigs);
  const projects: { config: string; parsed: ts.ParsedCommandLine }[] = [];
  const canonicalRoot = realpathSync(root);
  const extensions = vue ? vueExtensions(tsCompiler) : undefined;
  for (const config of configurations) {
    if (!isInside(canonicalRoot, realpathSync(config))) throw new Error(`TypeScript config must be inside the target: ${config}`);
    const parsed = readTsConfig(tsCompiler, config, extensions);
    for (const reference of parsed.projectReferences ?? []) {
      configurations.add(resolve(tsCompiler.resolveProjectReferencePath(reference)));
    }
    if (parsed.fileNames.length > 0 || !parsed.projectReferences?.length || parsed.errors.length > 0) {
      projects.push({ config, parsed });
    }
  }
  return { projects, tsCompiler };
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
  tsCompiler: TypeScriptCompiler, config: string, parsed: ts.ParsedCommandLine, scratch: string, legacyCompat: boolean,
): Promise<string> {
  const temporary = join(scratch, 'tsconfig.json');
  const typeRoots = tsCompiler.getEffectiveTypeRoots(parsed.options, { getCurrentDirectory: () => dirname(config) });
  await writeJsonAtomic(temporary, {
    extends: config,
    files: parsed.fileNames,
    include: [],
    exclude: [],
    references: parsed.projectReferences?.map((reference) => ({ path: tsCompiler.resolveProjectReferencePath(reference) })),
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

const cachedBundledLibSourceFiles = new Map<string, ts.SourceFile>();
let cachedBundledLibDir: string | undefined;

function bundledTypeScriptLibDir(): string {
  cachedBundledLibDir ??= dirname(requireSvega.resolve('typescript'));
  return cachedBundledLibDir;
}

function runBundledTypecheckInProcess(
  tsCompiler: TypeScriptCompiler,
  temporaryConfigPath: string,
  root: string,
): { readonly formatted: string; readonly exitCode: number } {
  let fatalDiag: ts.Diagnostic | undefined;
  const parsed = tsCompiler.getParsedCommandLineOfConfigFile(temporaryConfigPath, undefined, {
    ...tsCompiler.sys,
    getCurrentDirectory: () => root,
    onUnRecoverableConfigFileDiagnostic: (d) => { fatalDiag = d; },
  });
  const formatHost: ts.FormatDiagnosticsHost = {
    getCanonicalFileName: (f) => tsCompiler.sys.useCaseSensitiveFileNames ? f : f.toLowerCase(),
    getCurrentDirectory: () => root,
    getNewLine: () => '\n',
  };
  if (parsed === undefined) {
    const diags = fatalDiag === undefined ? [] : [fatalDiag];
    return { formatted: tsCompiler.formatDiagnostics(diags, formatHost), exitCode: 1 };
  }
  const effectiveOptions = parsed.options.skipDefaultLibCheck === undefined
    ? { ...parsed.options, skipDefaultLibCheck: true }
    : parsed.options;
  const libDir = bundledTypeScriptLibDir();
  const baseHost = tsCompiler.createCompilerHost(effectiveOptions);
  baseHost.getCurrentDirectory = () => root;
  const origGetSourceFile = baseHost.getSourceFile.bind(baseHost);
  baseHost.getSourceFile = (fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile) => {
    const resolved = resolve(root, fileName);
    if (!shouldCreateNewSourceFile && isInside(libDir, resolved)) {
      const verKey = typeof languageVersionOrOptions === 'number'
        ? String(languageVersionOrOptions)
        : `${languageVersionOrOptions.languageVersion}:${languageVersionOrOptions.impliedNodeFormat ?? ''}`;
      const key = `${resolved}\0${verKey}`;
      const hit = cachedBundledLibSourceFiles.get(key);
      if (hit !== undefined) return hit;
      const created = origGetSourceFile(fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile);
      if (created !== undefined) cachedBundledLibSourceFiles.set(key, created);
      return created;
    }
    return origGetSourceFile(fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile);
  };
  const program = tsCompiler.createProgram({
    rootNames: parsed.fileNames,
    options: effectiveOptions,
    configFileParsingDiagnostics: parsed.errors,
    host: baseHost,
  });
  const diagnostics = tsCompiler.sortAndDeduplicateDiagnostics(tsCompiler.getPreEmitDiagnostics(program));
  const formatted = diagnostics.length === 0 ? '' : tsCompiler.formatDiagnostics(diagnostics, formatHost);
  return { formatted, exitCode: diagnostics.length === 0 ? 0 : 2 };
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
    const { projects, tsCompiler } = await typecheckProjects(root, options.profile.workspaceRoots, vue);
    if (projects.length === 0 || tsCompiler === undefined) {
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
          const temporary = await writeTypecheckConfig(tsCompiler, config, parsed, join(scratch, String(index)), legacyCompat);
          const args = [compiler, '--project', temporary, '--pretty', 'false'];
          commands.push(displayCommand(process.execPath, args));
          if (usingBundledCompiler && !parsed.projectReferences?.length && !ambientEnv().NODE_OPTIONS) {
            const inProc = runBundledTypecheckInProcess(tsCompiler, temporary, root);
            const diagnostics = parseTscOutput(inProc.formatted, root, tool);
            findings.push(...diagnostics);
            if (inProc.exitCode !== 0 && diagnostics.length === 0) {
              errors.push(`${tool} exited with code ${inProc.exitCode}. ${inProc.formatted.trim()}`.trim());
            }
          } else {
            const output = await executeFile(process.execPath, args, root, undefined, false, undefined, options.executor);
            const diagnostics = parseTscOutput([output.stdout, output.stderr].join('\n'), root, tool);
            findings.push(...diagnostics);
            if (output.error !== undefined) {
              errors.push(output.error);
            } else if (output.exitCode !== 0 && diagnostics.length === 0) {
              errors.push(`${tool} exited with code ${output.exitCode}. ${(output.stderr || output.stdout).trim()}`.trim());
            }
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
    const output = await executeFile(process.execPath, args, root, undefined, false, undefined, options.executor);
    const parsed = parseFindings('depcruise-json', {
      stdout: output.stdout, stderr: '', exitCode: output.exitCode, command: 'dependency-cruiser', tool: 'depcruise', worktreeRoot: root,
    });
    findings = [...parsed.findings];
    error = output.error;
    if (error === undefined && findings.length === 0 && (output.exitCode !== 0 || !hasDepcruiseReport(output.stdout))) {
      error = `dependency-cruiser did not produce a usable report (exit ${output.exitCode}). ${output.stderr.trim()}`.trim();
    }
    error ??= parsed.error;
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
  const fastList = await tryListWorktreeFilesFast(directory, 'cached-and-others');
  const entries = fastList ?? (await execGit(directory, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'])).split('\0');
  const canonicalDirectory = realpathSync(directory);
  const files: string[] = [];
  for (const entry of entries.filter((name) => name !== '' && !isIgnoredPath(normalize(name)))) {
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

async function policyFiles(
  root: string, workspaceRoots: readonly string[], inferred: boolean | undefined, files?: readonly string[],
): Promise<string[]> {
  const candidates = files ?? (inferred ?? isInferredWorkspaceRoots(root, workspaceRoots)
    ? await projectFiles(root)
    : workspaceDirectories(root, workspaceRoots).flatMap(globFiles));
  const paths = candidates.map((entry) => resolve(root, entry))
    .filter((path) => isInside(root, path) && /\.(?:ts|tsx|mts|cts)$/.test(path));
  return [...new Set(paths)].sort();
}

function auditTypeScript(
  tsCompiler: TypeScriptCompiler, file: string, source: string, strict: boolean, changedLines: readonly LineRange[],
): GateFinding[] {
  const parsed = tsCompiler.createSourceFile(file, source, tsCompiler.ScriptTarget.Latest);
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
    const rule = strict && node.kind === tsCompiler.SyntaxKind.AnyKeyword ? {
      ruleId: 'ts/no-explicit-any', message: 'Use a specific type or narrow unknown.',
    } : tsCompiler.isNonNullExpression(node) ? {
      ruleId: 'ts/no-non-null-assertion', message: 'Check for null or undefined before using this value.',
    } : undefined;
    if (rule !== undefined) {
      const position = tsCompiler.isNonNullExpression(node) ? assertionPosition(node) : node.getStart(parsed);
      const { line, character } = parsed.getLineAndCharacterOfPosition(position);
      findings.push({ tool: 'policy', ...rule, file, line: line + 1, column: character + 1, severity: 'error' });
    }
    tsCompiler.forEachChild(node, visit);
  }
  visit(parsed);
  return findings;
}

export async function runTsJsPolicyAudit(options: TsJsCheckOptions): Promise<RawCheckOutput> {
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
    const paths = await policyFiles(root, options.profile.workspaceRoots, options.workspaceRootsInferred, options.targetFiles);
    if (paths.length > 0) {
      const tsCompiler = await loadTypeScript();
      for (const path of paths) {
        try {
          if (!(await lstat(path)).isFile() || !isInside(canonicalRoot, await realpath(path))) continue;
          const file = findingPath(root, path);
          const changedLines = options.profile.scope.changedLines.get(file) ?? [];
          findings.push(...auditTypeScript(tsCompiler, file, await readFile(path, 'utf8'), strict, changedLines));
        } catch (cause) {
          if (!isMissing(cause)) throw cause;
        }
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

function resolveNearestModuleType(filePath: string, stopAtRoot?: string): 'module' | 'commonjs' | 'auto' {
  if (filePath.endsWith('.mjs')) return 'module';
  if (filePath.endsWith('.cjs')) return 'commonjs';
  const boundary = stopAtRoot === undefined ? undefined : resolve(stopAtRoot);
  let current = dirname(resolve(filePath));
  for (;;) {
    const pkgPath = join(current, 'package.json');
    if (statSync(pkgPath, { throwIfNoEntry: false })?.isFile()) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(pkgPath, 'utf8'));
        if (!isRecord(parsed) || parsed.type === undefined) return 'auto';
        return parsed.type === 'module' ? 'module' : 'commonjs';
      } catch {
        return 'commonjs';
      }
    }
    if (boundary !== undefined && current === boundary) return 'auto';
    const parent = dirname(current);
    if (parent === current) return 'auto';
    current = parent;
  }
}

const validJsSyntaxDigests = new Set<string>();
function resolveJsSyntaxDiskCacheDir(): string {
  return join(resolveCacheRoot(ambientEnv()), 'js-syntax-ok-v1');
}

function hasPersistedValidJsSyntax(digest: string): boolean {
  if (validJsSyntaxDigests.has(digest)) return true;
  if (statSync(join(resolveJsSyntaxDiskCacheDir(), digest.slice(0, 2), digest), { throwIfNoEntry: false })?.isFile()) {
    rememberValidJsSyntax(digest, false);
    return true;
  }
  return false;
}

function rememberValidJsSyntax(digest: string, persistToDisk = true): void {
  if (validJsSyntaxDigests.size >= 1024) {
    const oldest = validJsSyntaxDigests.values().next().value;
    if (oldest !== undefined) validJsSyntaxDigests.delete(oldest);
  }
  validJsSyntaxDigests.add(digest);
  if (persistToDisk) {
    try {
      const bucket = join(resolveJsSyntaxDiskCacheDir(), digest.slice(0, 2));
      mkdirSync(bucket, { recursive: true, mode: 0o700 });
      writeFileSync(join(bucket, digest), '');
    } catch {}
  }
}

function checkEsmSyntaxInProcess(
  tsCompiler: TypeScriptCompiler,
  body: string,
  filePath: string,
): { readonly ok: true } | { readonly ok: false; readonly syntaxError?: { readonly line: number; readonly message: string } } {
  if (body.length > 65_536) return { ok: false };
  const sf = tsCompiler.createSourceFile('check.mjs', body, tsCompiler.ScriptTarget.ESNext, true, tsCompiler.ScriptKind.JS);
  const topScope = new Set<string>();
  const exportedNames = new Set<string>();
  const hasExportModifier = (stmt: ts.Statement): boolean =>
    tsCompiler.canHaveModifiers(stmt)
    && (tsCompiler.getModifiers(stmt)?.some((m) => m.kind === tsCompiler.SyntaxKind.ExportKeyword) ?? false);
  const hasDefaultModifier = (stmt: ts.Statement): boolean =>
    tsCompiler.canHaveModifiers(stmt)
    && (tsCompiler.getModifiers(stmt)?.some((m) => m.kind === tsCompiler.SyntaxKind.DefaultKeyword) ?? false);
  const out = tsCompiler.transpileModule(body, {
    fileName: 'check.js',
    reportDiagnostics: true,
    compilerOptions: {
      allowJs: true,
      alwaysStrict: true,
      target: tsCompiler.ScriptTarget.ESNext,
      module: tsCompiler.ModuleKind.CommonJS,
    },
  });
  if ((out.diagnostics?.length ?? 0) > 0) {
    const firstDiag = out.diagnostics?.[0];
    if (firstDiag !== undefined && firstDiag.start !== undefined) {
      const line = sf.getLineAndCharacterOfPosition(firstDiag.start).line + 1;
      const msg = tsCompiler.flattenDiagnosticMessageText(firstDiag.messageText, ' ');
      return { ok: false, syntaxError: { line, message: `SyntaxError: ${msg}` } };
    }
    return { ok: false };
  }
  for (const stmt of sf.statements) {
    if (stmt.kind === tsCompiler.SyntaxKind.ReturnStatement) return { ok: false };
    if (tsCompiler.isExportAssignment(stmt)) {
      if (exportedNames.has('default')) return { ok: false };
      exportedNames.add('default');
    } else if (tsCompiler.isVariableStatement(stmt)) {
      const isLex = (stmt.declarationList.flags & (tsCompiler.NodeFlags.Let | tsCompiler.NodeFlags.Const)) !== 0;
      const isExp = hasExportModifier(stmt);
      for (const decl of stmt.declarationList.declarations) {
        if (!tsCompiler.isIdentifier(decl.name)) return { ok: false };
        if (isLex && topScope.has(decl.name.text)) return { ok: false };
        topScope.add(decl.name.text);
        if (isExp) {
          if (exportedNames.has(decl.name.text)) return { ok: false };
          exportedNames.add(decl.name.text);
        }
      }
    } else if (tsCompiler.isFunctionDeclaration(stmt)) {
      if (stmt.name !== undefined) topScope.add(stmt.name.text);
      if (hasExportModifier(stmt)) {
        const expName = hasDefaultModifier(stmt) ? 'default' : stmt.name?.text;
        if (expName === undefined || exportedNames.has(expName)) return { ok: false };
        exportedNames.add(expName);
      }
    } else if (tsCompiler.isClassDeclaration(stmt)) {
      if (stmt.name !== undefined) {
        if (topScope.has(stmt.name.text)) return { ok: false };
        topScope.add(stmt.name.text);
      }
      if (hasExportModifier(stmt)) {
        const expName = hasDefaultModifier(stmt) ? 'default' : stmt.name?.text;
        if (expName === undefined || exportedNames.has(expName)) return { ok: false };
        exportedNames.add(expName);
      }
    } else if (tsCompiler.isImportDeclaration(stmt) && stmt.importClause !== undefined) {
      if (stmt.importClause.name !== undefined) topScope.add(stmt.importClause.name.text);
      const bindings = stmt.importClause.namedBindings;
      if (bindings !== undefined) {
        if (tsCompiler.isNamespaceImport(bindings)) topScope.add(bindings.name.text);
        else for (const sp of bindings.elements) topScope.add(sp.name.text);
      }
    } else if (tsCompiler.isExportDeclaration(stmt) && stmt.exportClause !== undefined && tsCompiler.isNamedExports(stmt.exportClause)) {
      for (const el of stmt.exportClause.elements) {
        const local = (el.propertyName ?? el.name).text;
        if (stmt.moduleSpecifier === undefined && !topScope.has(local)) return { ok: false };
        if (exportedNames.has(el.name.text)) return { ok: false };
        exportedNames.add(el.name.text);
      }
    }
  }
  try {
    new Script(`(async function (exports, require, module) { "use strict";\n${out.outputText}\n});`, { filename: filePath });
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

async function checkJsSyntaxFast(
  filePath: string,
  stopAtRoot?: string,
): Promise<{ readonly valid: true } | { readonly valid: false; readonly digest?: string; readonly syntaxError?: { readonly line: number; readonly message: string } }> {
  if (ambientEnv().NODE_OPTIONS) return { valid: false };
  const moduleType = resolveNearestModuleType(filePath, stopAtRoot);
  let raw: Buffer;
  try {
    raw = readFileSync(filePath);
  } catch {
    return { valid: false };
  }
  const digest = createHash('sha256').update(process.version).update('\0').update(moduleType).update('\0').update(raw).digest('hex');
  if (hasPersistedValidJsSyntax(digest)) return { valid: true };
  const text = raw.toString('utf8');
  const body = text.startsWith('#!') ? text.slice(text.indexOf('\n') === -1 ? text.length : text.indexOf('\n')) : text;
  if (moduleType === 'commonjs' || moduleType === 'auto') {
    try {
      new Script(`(function (exports, require, module, __filename, __dirname) { ${body}\n});`, { filename: filePath });
      rememberValidJsSyntax(digest, false);
      return { valid: true };
    } catch (cjsErr) {
      if (moduleType === 'commonjs' || !/\b(?:import|export|await)\b/.test(body)) {
        if (cjsErr instanceof SyntaxError && typeof cjsErr.stack === 'string') {
          return { valid: false, syntaxError: parseNodeCheckError(cjsErr.stack) };
        }
        return { valid: false };
      }
    }
  }
  const tsCompiler = await loadTypeScript();
  const esmRes = checkEsmSyntaxInProcess(tsCompiler, body, filePath);
  if (esmRes.ok) {
    rememberValidJsSyntax(digest, false);
    return { valid: true };
  }
  if (esmRes.syntaxError !== undefined) {
    return { valid: false, syntaxError: esmRes.syntaxError };
  }
  return { valid: false, digest };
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
    const canonicalRoot = realpathSync(root);
    const paths = [...new Set(
      candidates.map((entry) => resolve(root, entry)).filter((path) => isInside(root, path) && isJsSyntaxFile(path)),
    )].sort();
    for (const path of paths) {
      try {
        if (!lstatSync(path).isFile() || !isInside(canonicalRoot, realpathSync(path))) continue;
      } catch (cause) {
        if (isMissing(cause)) continue;
        throw cause;
      }
      checked++;
      const args = ['--check', path];
      commands.push(displayCommand(process.execPath, args));
      const fastSyntax = await checkJsSyntaxFast(path, root);
      if (fastSyntax.valid) continue;
      if (fastSyntax.syntaxError !== undefined) {
        findings.push({
          tool: 'js-syntax',
          ruleId: 'js/syntax',
          file: findingPath(root, path),
          line: fastSyntax.syntaxError.line,
          severity: 'error',
          message: fastSyntax.syntaxError.message,
        });
        continue;
      }
      const output = await executeFile(process.execPath, args, root);
      if (output.error !== undefined) {
        errors.push(output.error);
      } else if (output.exitCode !== 0) {
        const { line, message } = parseNodeCheckError(output.stderr || output.stdout);
        findings.push({
          tool: 'js-syntax', ruleId: 'js/syntax', file: findingPath(root, path), line, severity: 'error', message,
        });
      } else if (fastSyntax.digest !== undefined) {
        rememberValidJsSyntax(fastSyntax.digest);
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
  const rawList = options.files !== undefined
    ? options.files
    : options.file === undefined
      ? []
      : [options.file];
  const resolvedFiles = rawList.map((entry) => resolve(root, entry));
  const requireTarget = createRequire(join(root, 'package.json'));
  const vitest = resolveEntrypoint(requireTarget, 'vitest/vitest.mjs');
  if (vitest !== undefined) return { tool: 'vitest', executable: process.execPath, args: [vitest, 'run', '--no-cache', ...resolvedFiles] };
  const jest = resolveEntrypoint(requireTarget, 'jest/bin/jest.js');
  if (jest !== undefined) {
    const args = resolvedFiles.length === 0 ? ['--no-cache'] : ['--no-cache', '--runTestsByPath', ...resolvedFiles];
    return { tool: 'jest', executable: process.execPath, args: [jest, ...args] };
  }
  const manifest = await readJsonIfExists(join(root, 'package.json'));
  if (isRecord(manifest) && isRecord(manifest.scripts) && typeof manifest.scripts.test === 'string'
    && manifest.scripts.test.trim()) {
    const manager = options.packageManager ?? detectPackageManager(root) ?? 'npm';
    const args = ['test', ...(manager === 'npm' && resolvedFiles.length > 0 ? ['--'] : []), ...resolvedFiles];
    return { tool: 'generic-test', executable: manager, args };
  }
  return { tool: 'node-test', executable: process.execPath, args: ['--test', ...resolvedFiles] };
}

function hasAtMostOneDiscoveredNodeTestFile(root: string): boolean {
  let testFiles = 0;
  const walk = (dir: string, depth: number): boolean => {
    if (depth > 3) return false;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    if (entries.length > 32) return false;
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      if (entry.isDirectory()) {
        if (!walk(join(dir, entry.name), depth + 1)) return false;
      } else if (entry.isFile() && /\.[cm]?[jt]sx?$/i.test(entry.name)) {
        const stem = entry.name.replace(/\.[cm]?[jt]sx?$/i, '');
        if (/(?:^test$|[._-]test$|^test-)/i.test(stem) || /(?:^|[/\\])test$/i.test(dir)) {
          testFiles += 1;
          if (testFiles > 1) return false;
        }
      } else if (entry.isSymbolicLink()) {
        return false;
      }
    }
    return true;
  };
  return walk(root, 0);
}

export async function previewTsJsTestCommand(options: TestRunOptions): Promise<string> {
  const { executable, args } = await tsJsTestCommand(options, resolve(options.worktreeRoot));
  return displayCommand(executable, args);
}

export async function runTsJsTest(
  options: TestRunOptions,
  environment: NodeJS.ProcessEnv = ambientEnv(),
  limits?: typeof MISSION_PROCESS_LIMITS,
  executor?: GenericCommandExecutor,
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
    if (options.trustStatus === 'untrusted' || options.trustStatus === 'changed') {
      throw new Error(`Repository-defined commands require approval. Run: ${options.trustFix ?? 'svega trust approve'}`);
    }
    const scratch = await scratchDirectory(root, options.cacheRoot ?? resolveCacheRoot(), 'test-');
    try {
      const temporary = join(scratch, 'tmp');
      const cache = join(scratch, 'cache');
      await Promise.all([ensureDir(temporary), ensureDir(cache)]);
      const env: NodeJS.ProcessEnv = {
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
      const plan = options.budgetPlan;
      const canObserveNode = plan !== undefined
        && tool === 'node-test'
        && (plan.budget.adapter === undefined || plan.budget.adapter === 'auto' || plan.budget.adapter === 'node-test')
        && (!env.NODE_OPTIONS || env.NODE_OPTIONS.trim() === '');
      if (canObserveNode && plan !== undefined) {
        const explicitFiles = options.files !== undefined
          ? options.files
          : options.file === undefined
            ? []
            : [options.file];
        const observed = await runObservedNodeTestPlan({
          worktreeRoot: root,
          scratchDir: scratch,
          executable: resolved.executable,
          nodeArgs: ['--test'],
          explicitFiles,
          stdoutReporter: 'tap',
          env,
          plan,
          ...(limits?.timeout === undefined ? {} : { timeoutMs: limits.timeout }),
        });
        return {
          tool,
          mode,
          command,
          durationMs: performance.now() - start,
          exitCode: observed.exitCode,
          status: observed.exitCode === 0 ? 'pass' : 'fail',
          stdout: observed.stdout,
          stderr: observed.stderr,
          execution: observed.execution,
          budget: observed.budget,
          ...(options.impact === undefined ? {} : { impact: options.impact }),
        };
      }
      const execute = tool === 'generic-test' ? executePackageManager : executeFile;
      const singleSelected = (options.file !== undefined && options.files === undefined)
        || (options.files !== undefined && options.files.length === 1);
      const execArgs = tool === 'node-test' && (singleSelected || hasAtMostOneDiscoveredNodeTestFile(root))
        ? ['--test', '--experimental-test-isolation=none', ...resolved.args.slice(1)]
        : resolved.args;
      const output = await execute(resolved.executable, execArgs, root, env, false, limits, executor);
      const boundary = plan !== undefined ? await evaluateOpaqueCommandBudgetBoundary(root, plan, command) : undefined;
      const rawStderr = output.error === undefined ? output.stderr : output.error;
      const mergedStderr = boundary?.blockingMessage === undefined
        ? rawStderr
        : [rawStderr, boundary.blockingMessage].filter(Boolean).join('\n');
      const finalExitCode = boundary?.blockingMessage !== undefined && output.exitCode === 0 ? 1 : output.exitCode;
      return {
        tool, mode, command, durationMs: performance.now() - start, exitCode: finalExitCode,
        status: output.error !== undefined ? 'error' : finalExitCode === 0 ? 'pass' : 'fail',
        stdout: output.stdout, stderr: mergedStderr,
        execution: classifyTestExecution({
          exitCode: output.exitCode, stdout: output.stdout, stderr: output.stderr,
          workspace: { cwd: root, root },
          ...(output.error !== undefined ? { startupFailure: output.error } : {}),
        }),
        ...(boundary === undefined ? {} : { budget: boundary.budget }),
        ...(options.impact === undefined ? {} : { impact: options.impact }),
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
