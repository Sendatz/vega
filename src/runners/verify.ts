import { exec as shell, execFile } from 'node:child_process';
import { lstat, mkdtemp, realpath, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { ensureDir } from '../core/cache.js';
import { ambientEnv, withoutReceiptSigningKeys } from '../core/signing-env.js';
import { playwrightConfigs } from '../core/stack-detector.js';
import type { CachePaths, TrustStatus, VerifyPackConfig } from '../types.js';
import { isInside } from './generic.js';

type Executor = (command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv) => Promise<{
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}>;

const exec = promisify(execFile);
const execShell = promisify(shell);
export { playwrightConfigs };

function findLocalCli(cwd: string): string | undefined {
  const require = createRequire(join(cwd, 'package.json'));
  for (const name of ['@playwright/test/cli', 'playwright/cli']) {
    try {
      return require.resolve(name);
    } catch (error) {
      if (!(error instanceof Error && 'code' in error
        && (error.code === 'MODULE_NOT_FOUND' || error.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED'))) throw error;
    }
  }
  return undefined;
}

async function execute(
  command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, custom: boolean, repositoryTrusted: boolean,
): ReturnType<Executor> {
  const localCli = !custom && repositoryTrusted ? findLocalCli(cwd) : undefined;
  const options = { cwd, env, maxBuffer: 16 * 1024 * 1024 };
  try {
    const result = custom ? await execShell(command, options) : await exec(
      localCli === undefined ? command : process.execPath, localCli === undefined ? args : [localCli, ...args], options,
    );
    return { exitCode: 0, ...result };
  } catch (error) {
    if (error instanceof Error && 'code' in error && typeof error.code === 'number'
      && 'stdout' in error && typeof error.stdout === 'string'
      && 'stderr' in error && typeof error.stderr === 'string') {
      return { exitCode: error.code, stdout: error.stdout, stderr: error.stderr };
    }
    throw error;
  }
}

interface VerifyPlan {
  readonly configPath?: string;
  readonly command: string;
  readonly artifactDir: string;
  readonly reportPath: string;
}

export type VerifyReport =
  | (VerifyPlan & { readonly status: 'dry-run' })
  | (VerifyPlan & {
    readonly status: 'pass' | 'fail';
    readonly exitCode: number;
    readonly durationMs: number;
    readonly stdout: string;
    readonly stderr: string;
  })
  | (Partial<VerifyPlan> & { readonly status: 'error'; readonly error: string });

async function discoverConfig(root: string, configPath?: string): Promise<string> {
  const candidates = configPath === undefined ? playwrightConfigs : [configPath];
  for (const candidate of candidates) {
    const path = resolve(root, candidate);
    try {
      if ((await stat(path)).isFile()) return path;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
  }
  throw new Error(configPath === undefined ? 'No Playwright config found in ' + root
    : 'Playwright config could not be found: ' + resolve(root, configPath));
}

type VerifyTarget = { readonly kind: 'playwright'; readonly configPath: string }
  | { readonly kind: 'command'; readonly configPath?: string; readonly command: string };

function planRun(target: VerifyTarget, evidenceDir: string, specFilter?: string) {
  const artifactDir = join(evidenceDir, 'artifacts');
  const reportPath = join(evidenceDir, 'report.json');
  const { configPath } = target;
  const paths = { artifactDir, reportPath, ...(configPath === undefined ? {} : { configPath }) };
  if (target.kind === 'command') return { args: [], plan: { ...paths, command: target.command } };
  const args = [
    'test', '--config', target.configPath, '--output', artifactDir,
    '--reporter=json', '--update-snapshots=none',
    ...(specFilter === undefined ? [] : ['--', specFilter]),
  ];
  const command = ['playwright', ...args].map((arg) => /\s/.test(arg) ? JSON.stringify(arg) : arg).join(' ');
  return { args, plan: { ...paths, command } };
}

export async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    const parent = dirname(path);
    if (parent === path || !(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    const ancestor = await canonicalPath(parent);
    const belowFile = (await lstat(ancestor).catch(() => undefined))?.isFile();
    if (belowFile) throw Object.assign(new Error(`ENOTDIR: not a directory, realpath '${path}'`, { cause: error }), { code: 'ENOTDIR' });
    return join(ancestor, basename(path));
  }
}

async function resolveEvidenceDir(worktreeRoot: string, evidenceDir: string): Promise<string> {
  const [root, evidence] = await Promise.all([realpath(worktreeRoot), canonicalPath(resolve(evidenceDir))]);
  const related = relative(root, evidence);
  if (related !== '..' && !related.startsWith('..' + sep) && !isAbsolute(related)) {
    throw new Error('Playwright evidence must be outside the worktree.');
  }
  return evidence;
}

export async function runUiVerify(options: {
  readonly worktreeRoot: string;
  readonly cachePaths: CachePaths;
  readonly configPath?: string;
  readonly packConfig?: VerifyPackConfig;
  readonly trustStatus?: TrustStatus;
  readonly specFilter?: string;
  readonly dryRun?: boolean;
  readonly executor?: Executor;
}): Promise<VerifyReport> {
  let plan: VerifyPlan | undefined;
  const custom = options.packConfig?.command;
  try {
    const cwd = resolve(options.worktreeRoot);
    if (custom !== undefined && (!custom.trim() || options.trustStatus !== 'trusted')) {
      throw new Error('Pack verification commands require trust approval and a non-empty command.');
    }
    const explicitConfig = options.configPath ?? options.packConfig?.config;
    const target: VerifyTarget = custom === undefined
      ? { kind: 'playwright', configPath: await discoverConfig(cwd, explicitConfig) }
      : { kind: 'command', command: custom,
        ...(explicitConfig === undefined ? {} : { configPath: await discoverConfig(cwd, explicitConfig) }) };
    const repositoryTrusted = options.trustStatus === 'trusted';
    if (!options.dryRun && target.kind === 'playwright' && !repositoryTrusted
      && (explicitConfig === undefined || isInside(cwd, target.configPath)
        || isInside(await realpath(cwd), await realpath(target.configPath)))) {
      throw new Error('Playwright repository configs require repository trust. Review the repository and run svega trust approve.');
    }
    const evidenceDir = await resolveEvidenceDir(cwd, options.cachePaths.evidenceDir);
    if (options.dryRun) {
      return { ...planRun(target, join(evidenceDir, 'playwright-run'), options.specFilter).plan, status: 'dry-run' };
    }
    await ensureDir(evidenceDir);
    const runDir = await mkdtemp(join(evidenceDir, 'playwright-'));
    const run = planRun(target, runDir, options.specFilter);
    plan = run.plan;
    const env = withoutReceiptSigningKeys({
      ...ambientEnv(),
      ...options.packConfig?.env,
      SVEGA_EVIDENCE_DIR: runDir,
      SVEGA_ARTIFACT_DIR: plan.artifactDir,
      SVEGA_REPORT_PATH: plan.reportPath,
      SVEGA_SPEC_FILTER: options.specFilter,
      SVEGA_VERIFY_CONFIG: plan.configPath,
      PLAYWRIGHT_JSON_OUTPUT_FILE: plan.reportPath,
      PLAYWRIGHT_LAST_RUN_OUTPUT_FILE: join(runDir, 'last-run.json'),
      PLAYWRIGHT_TRANSFORM_CACHE_DIR: join(runDir, 'transform-cache'),
    });
    const start = Date.now();
    const command = custom ?? 'playwright';
    const result = await (options.executor === undefined ? execute(command, run.args, cwd, env, custom !== undefined, repositoryTrusted)
      : options.executor(command, run.args, cwd, env));
    return { ...plan, ...result, status: result.exitCode === 0 ? 'pass' : 'fail', durationMs: Date.now() - start };
  } catch (error) {
    const missing = custom === undefined && plan !== undefined && error instanceof Error && 'code' in error && error.code === 'ENOENT';
    return { ...plan, status: 'error', error: missing ? 'Playwright CLI was not found in the project or on PATH.'
      : error instanceof Error ? error.message : String(error) };
  }
}

export function formatVerifyReportText(report: VerifyReport): string {
  const prefix = report.configPath === undefined
    && (report.command !== undefined || (report.status === 'error' && report.error.startsWith('Pack verification')))
    ? 'Verify '
    : 'Playwright ';
  const lines = [prefix + report.status];
  if (report.command) lines.push(report.command);
  if (report.status === 'error') lines.push(report.error);
  else if (report.status !== 'dry-run') {
    lines.push('Exit code ' + report.exitCode, 'Report ' + report.reportPath);
    if (report.stderr.trim()) lines.push(report.stderr.trim());
  }
  return lines.join('\n');
}
