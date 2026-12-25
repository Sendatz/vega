import { lstatSync } from 'node:fs';
import { lstat, mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { ensureDir } from '../core/cache.js';
import { ambientEnv, withoutReceiptSigningKeys } from '../core/signing-env.js';
import { playwrightConfigs } from '../core/stack-detector.js';
import type { CachePaths, TrustStatus, VerifyPackConfig } from '../types.js';
import { holdInterrupts, runBounded, type BoundedHost } from './bounded-command.js';
import { isInside } from './generic.js';
import { MISSION_PROCESS_LIMITS } from './ts-js.js';

type Executor = (
  command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number,
) => Promise<{
  readonly exitCode: number;
  readonly timedOut?: boolean;
  readonly stdout: string;
  readonly stderr: string;
}>;

export { playwrightConfigs };

const isMissing = (error: unknown): boolean => error instanceof Error && 'code' in error && error.code === 'ENOENT';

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
  command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number,
  custom: boolean, repositoryTrusted: boolean, host?: BoundedHost,
): ReturnType<Executor> {
  const localCli = !custom && repositoryTrusted ? findLocalCli(cwd) : undefined;
  const options = { cwd, env, timeoutMs, maxBuffer: 16 * 1024 * 1024 };
  const result = await runBounded(custom ? { command, ...options } : {
    command: localCli === undefined ? command : process.execPath,
    args: localCli === undefined ? args : [localCli, ...args],
    ...options,
  }, host);
  if (result.stopped === undefined) return result;
  const missing = result.stopped === 'launch' && result.failure.includes('(ENOENT)');
  throw Object.assign(new Error(result.failure), missing ? { code: 'ENOENT' } : {});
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
      if (!isMissing(error)) throw error;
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
    if (parent === path || !isMissing(error)) throw error;
    const ancestor = await canonicalPath(parent);
    const belowFile = (await lstat(ancestor).catch(() => undefined))?.isFile();
    if (belowFile) throw Object.assign(new Error(`ENOTDIR: not a directory, realpath '${path}'`, { cause: error }), { code: 'ENOTDIR' });
    return join(ancestor, basename(path));
  }
}

async function resolveEvidenceDir(worktreeRoot: string, evidenceDir: string): Promise<string> {
  const [root, evidence] = await Promise.all([realpath(worktreeRoot), canonicalPath(resolve(evidenceDir))]);
  if (isInside(root, evidence)) {
    throw new Error('Playwright evidence must be outside the worktree.');
  }
  return evidence;
}

function identify(path: string) {
  const { dev, ino } = lstatSync(path, { bigint: true });
  return { path, unchanged: () => {
    const now = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    return now?.dev === dev && now.ino === ino;
  } };
}

async function allocateCache(evidenceDir: string) {
  const parent = identify(evidenceDir);
  const path = await mkdtemp(join(evidenceDir, 'transform-cache-'));
  return { parent, ...identify(path) };
}

async function removeCache({ parent, path, unchanged }: Awaited<ReturnType<typeof allocateCache>>): Promise<string | undefined> {
  try {
    if (!parent.unchanged()) throw new Error('parent directory changed');
    await lstat(path);
    if (!unchanged()) throw new Error('not the directory this run created');
    await rm(path, { recursive: true, force: true });
    await lstat(path);
    throw new Error('still present after removal');
  } catch (error) {
    if (isMissing(error) && parent.unchanged() && !lstatSync(path, { throwIfNoEntry: false })) return undefined;
    return `Could not remove Playwright transform cache ${path}: ${String(error)}`;
  }
}

function messageOf(error: unknown): string {
  try {
    return String(error instanceof Error ? error.message : error);
  } catch {
    return 'Unprintable thrown value.';
  }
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
  readonly host?: BoundedHost;
}): Promise<VerifyReport> {
  const custom = options.packConfig?.command;
  let interrupts: ReturnType<typeof holdInterrupts> | undefined;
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
    const plan: VerifyPlan = run.plan;
    if (options.executor === undefined) interrupts = holdInterrupts(options.host);
    const cache = await allocateCache(evidenceDir);
    let report: VerifyReport;
    let cleanup: string | undefined;
    try {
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
        PLAYWRIGHT_TRANSFORM_CACHE_DIR: cache.path,
      });
      const start = Date.now();
      const command = custom ?? 'playwright';
      const timeoutMs = options.packConfig?.timeoutMs ?? MISSION_PROCESS_LIMITS.timeout;
      const { timedOut, ...result } = await (options.executor === undefined
        ? execute(command, run.args, cwd, env, timeoutMs, custom !== undefined, repositoryTrusted, interrupts?.host)
        : options.executor(command, run.args, cwd, env, timeoutMs));
      if (timedOut) throw new Error(`Timed out after ${timeoutMs}ms`);
      report = { ...plan, ...result, status: result.exitCode === 0 ? 'pass' : 'fail', durationMs: Date.now() - start };
    } catch (error) {
      const missing = custom === undefined && isMissing(error);
      report = { ...plan, status: 'error', error: missing ? 'Playwright CLI was not found in the project or on PATH.' : messageOf(error) };
    } finally {
      cleanup = await removeCache(cache);
    }
    if (cleanup === undefined) return report;
    return { ...plan, status: 'error', error: report.status === 'error' ? `${report.error}\n${cleanup}` : cleanup };
  } catch (error) {
    return { status: 'error', error: messageOf(error) };
  } finally {
    interrupts?.release();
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
