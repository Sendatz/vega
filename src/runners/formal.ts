import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify, stripVTControlCharacters } from 'node:util';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { execGit } from '../core/git.js';
import { discoverModelCatalog } from '../core/model-catalog.js';
import type { FormalModelCatalogEntry, PackLayer } from '../types.js';

type Executor = (command: string, args: readonly string[], cwd: string) => Promise<{
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}>;

interface FormalSpec {
  readonly id: string;
  readonly file: string;
  readonly args: readonly string[];
  readonly coveredFiles?: readonly string[];
  readonly syncedCommitSha?: string;
}

export interface FormalSpecResult {
  readonly id: string;
  readonly file: string;
  readonly mutant: boolean;
  readonly command: string;
  readonly status: 'pass' | 'fail' | 'inconclusive' | 'drift';
  readonly durationMs: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly detail?: string;
  readonly driftedFiles?: readonly string[];
}

export type FormalRunReport = { readonly results: readonly FormalSpecResult[] } & (
  | { readonly status: 'pass' | 'fail' | 'drift' }
  | { readonly status: 'inconclusive' | 'error'; readonly detail: string }
);

const exec = promisify(execFile);

async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    const parent = dirname(path);
    if (parent === path || !(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    return join(await canonicalPath(parent), basename(path));
  }
}

const execute: Executor = async (command, args, worktreeRoot) => {
  const [root, cache] = await Promise.all([realpath(worktreeRoot), canonicalPath(resolve(resolveCacheRoot()))]);
  const rel = relative(root, cache);
  if (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)) {
    throw new Error('Quint cache must be outside the worktree.');
  }
  await ensureDir(cache);
  const cwd = await mkdtemp(join(cache, 'quint-'));
  try {
    return { exitCode: 0, ...await exec(command, args, { cwd, maxBuffer: 16 * 1024 * 1024 }) };
  } catch (error) {
    if (error instanceof Error && 'code' in error && typeof error.code === 'number'
      && 'stdout' in error && typeof error.stdout === 'string'
      && 'stderr' in error && typeof error.stderr === 'string') {
      return { exitCode: error.code, stdout: error.stdout, stderr: error.stderr };
    }
    throw error;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
};

function buildVerifyArgs(entry: FormalModelCatalogEntry): readonly string[] {
  const args: string[] = [];
  if (entry.main !== undefined) args.push('--main', entry.main);
  if (entry.init !== undefined) args.push('--init', entry.init);
  if (entry.step !== undefined) args.push('--step', entry.step);
  if (entry.invariant !== undefined) args.push('--invariant', entry.invariant);
  if (entry.bounds !== undefined) args.push('--max-steps', entry.bounds);
  args.push(...entry.args);
  return args;
}

function toFormalSpec(entry: FormalModelCatalogEntry): FormalSpec {
  return {
    id: entry.id,
    file: entry.file,
    args: buildVerifyArgs(entry),
    ...(entry.coveredFiles.length > 0 ? { coveredFiles: entry.coveredFiles } : {}),
    ...(entry.syncedCommitSha === undefined ? {} : { syncedCommitSha: entry.syncedCommitSha }),
  };
}

function formatCollisionError(id: string, matches: readonly FormalModelCatalogEntry[]): string {
  const lines = [`Ambiguous Quint spec ${id} matches ${matches.length} models across origins:`];
  for (const match of matches) {
    const originLabel = match.origin.source === 'pack'
      ? `pack:${match.origin.packId ?? 'external'}`
      : 'repository';
    lines.push(`  - ${originLabel} (${match.file}) -> svega check-model --dir ${match.origin.root} --spec ${id}`);
  }
  return lines.join('\n');
}

const nameDiff = ['-c', 'diff.autoRefreshIndex=false', 'diff', '--name-only', '--no-renames', '--no-ext-diff', '-z'];

async function workingFiles(root: string): Promise<string[]> {
  const outputs = await Promise.all([
    execGit(root, [...nameDiff, '--cached', 'HEAD', '--']),
    execGit(root, [...nameDiff, '--']),
    execGit(root, ['ls-files', '--others', '--exclude-standard', '-z']),
  ]);
  return outputs.flatMap((output) => output.split('\0').filter(Boolean));
}

async function specDrift(
  root: string, coveredFiles: readonly string[], syncedCommitSha: string, working: () => Promise<string[]>,
): Promise<{ readonly driftedFiles: readonly string[]; readonly detail: string } | undefined> {
  const verified = /^[a-f0-9]{4,64}$/i.test(syncedCommitSha)
    ? await execGit(root, ['rev-parse', '--verify', '--end-of-options', syncedCommitSha + '^{commit}'])
      .then((sha) => sha.trim(), () => undefined)
    : undefined;
  const covered = [...new Set(coveredFiles.map((file) => relative(root, resolve(root, file)).split(sep).join('/')))].sort();
  if (verified === undefined) return { driftedFiles: covered, detail: 'Could not verify synced commit ' + syncedCommitSha + '.' };
  const [committed, pending] = await Promise.all([
    execGit(root, [...nameDiff, verified + '..HEAD', '--']),
    working(),
  ]);
  const driftedFiles = [...new Set([...committed.split('\0').filter(Boolean), ...pending])]
    .filter((file) => covered.some((path) => file === path || file.startsWith(path + '/'))).sort();
  return driftedFiles.length ? { driftedFiles, detail: 'Covered files changed since ' + syncedCommitSha + '.' } : undefined;
}

function describeVerification(exitCode: number, output: string, mutant: boolean):
  Pick<FormalSpecResult, 'status' | 'detail'> {
  if (exitCode === 0) {
    return mutant ? { status: 'fail', detail: 'Mutant survived verification.' } : { status: 'pass' };
  }
  if (/^\[violation\]/m.test(stripVTControlCharacters(output))) {
    return mutant ? { status: 'pass', detail: 'Mutant produced a counterexample.' }
      : { status: 'fail', detail: 'Quint produced a counterexample.' };
  }
  return { status: 'inconclusive', detail: output.trim() || 'Quint exited with code ' + exitCode };
}

async function findQuint(worktreeRoot: string, formalDir: string): Promise<string> {
  const directories = new Set([worktreeRoot]);
  for (let dir = formalDir; ; dir = dirname(dir)) {
    directories.add(dir);
    if (dir === dirname(dir)) break;
  }
  for (const dir of directories) {
    const binary = join(dir, 'node_modules', '.bin', 'quint');
    try {
      if (!(await stat(binary)).isFile()) continue;
      await access(binary, constants.X_OK);
      return binary;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error
        && (error.code === 'ENOENT' || error.code === 'EACCES' || error.code === 'ENOTDIR'))) throw error;
    }
  }
  return 'quint';
}

async function runSpec(spec: FormalSpec, mutant: boolean, worktreeRoot: string, binary: string, executor: Executor): Promise<FormalSpecResult> {
  const args = ['verify', spec.file, ...spec.args];
  const command = [binary, ...args].join(' ');
  const start = Date.now();
  try {
    const { exitCode, stdout, stderr } = await executor(binary, args, worktreeRoot);
    return { id: spec.id, file: spec.file, mutant, command, durationMs: Date.now() - start, stdout, stderr,
      ...describeVerification(exitCode, [stderr.trim(), stdout.trim()].filter(Boolean).join('\n'), mutant) };
  } catch (error) {
    const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT';
    return { id: spec.id, file: spec.file, mutant, command, status: 'inconclusive', durationMs: Date.now() - start,
      stdout: '', stderr: '', detail: missing ? 'Quint CLI was not found on PATH.'
        : error instanceof Error ? error.message : String(error) };
  }
}

export async function runFormalChecks(options: {
  readonly worktreeRoot: string;
  readonly formalDirs?: readonly (string | { readonly dir: string })[];
  readonly explicitDirs?: readonly string[];
  readonly repositoryModelDirs?: readonly string[];
  readonly packFormalDirs?: readonly {
    readonly dir: string;
    readonly packId?: string;
    readonly packScope?: PackLayer;
  }[];
  readonly specId?: string;
  readonly all?: boolean;
  readonly verifyMutants?: boolean;
  readonly executor?: Executor;
}): Promise<FormalRunReport> {
  const root = resolve(options.worktreeRoot);
  try {
    const useUnionDiscovery = (options.explicitDirs === undefined || options.explicitDirs.length === 0)
      && (options.repositoryModelDirs !== undefined || options.packFormalDirs !== undefined);
    const catalog = useUnionDiscovery
      ? discoverModelCatalog({
        worktreeRoot: root,
        repositoryModelDirs: options.repositoryModelDirs ?? [],
        packFormalDirs: options.packFormalDirs ?? [],
      })
      : discoverModelCatalog({
        worktreeRoot: root,
        explicitDirs: options.explicitDirs !== undefined && options.explicitDirs.length > 0
          ? options.explicitDirs
          : (options.formalDirs ?? []).map((dir) => (typeof dir === 'string' ? dir : dir.dir)),
      });

    const catalogErrors = catalog.diagnostics.filter((diag) => diag.severity === 'error');
    if (catalogErrors.length > 0) {
      return {
        status: 'error',
        results: [],
        detail: catalogErrors.map((diag) => `${diag.path}: ${diag.message}`).join('\n'),
      };
    }

    const id = options.all ? undefined : options.specId;
    const selectedEntries = id === undefined
      ? catalog.entries
      : catalog.entries.filter((entry) => entry.id === id);
    if (id !== undefined && selectedEntries.length === 0) {
      return { status: 'error', results: [], detail: 'Unknown Quint spec ' + id };
    }
    if (id !== undefined && selectedEntries.length > 1) {
      return { status: 'error', results: [], detail: formatCollisionError(id, selectedEntries) };
    }
    if (selectedEntries.length === 0) {
      return { status: 'inconclusive', results: [], detail: 'No Quint models found.' };
    }

    const entryErrors = selectedEntries.flatMap((entry) =>
      entry.diagnostics.filter((diag) => diag.severity === 'error'),
    );
    if (entryErrors.length > 0) {
      return {
        status: 'error',
        results: [],
        detail: entryErrors.map((diag) => `${diag.path}: ${diag.message}`).join('\n'),
      };
    }

    const results: FormalSpecResult[] = [];
    const executor = options.executor ?? execute;
    let pending: Promise<string[]> | undefined;
    for (const entry of selectedEntries) {
      const spec = toFormalSpec(entry);
      const drift = spec.coveredFiles === undefined || spec.syncedCommitSha === undefined ? undefined
        : await specDrift(root, spec.coveredFiles, spec.syncedCommitSha, () => pending ??= workingFiles(root));
      const binary = await findQuint(root, dirname(spec.file));
      const result = await runSpec(spec, false, root, binary, executor);
      results.push(drift === undefined ? result : {
        ...result, ...drift, status: result.status === 'fail' ? 'fail' : 'drift',
        detail: [result.detail, drift.detail].filter(Boolean).join('\n'),
      });
      if (options.verifyMutants && entry.mutantFile !== undefined) {
        results.push(await runSpec({ ...spec, file: entry.mutantFile }, true, root, binary, executor));
      }
    }
    if (results.some((result) => result.status === 'fail')) return { status: 'fail', results };
    if (results.some((result) => result.status === 'drift')) return { status: 'drift', results };
    if (results.some((result) => result.status === 'inconclusive')) {
      return { status: 'inconclusive', results, detail: 'A Quint verification was inconclusive.' };
    }
    return { status: 'pass', results };
  } catch (error) {
    return { status: 'error', results: [], detail: error instanceof Error ? error.message : String(error) };
  }
}

export function formatFormalReportText(report: FormalRunReport): string {
  const lines = ['Quint ' + report.status];
  if ('detail' in report) lines.push(report.detail);
  for (const result of report.results) {
    lines.push(result.id + ' ' + result.status + ' (' + result.file + ')');
    if (result.detail !== undefined) lines.push(result.detail);
    if (result.driftedFiles?.length) lines.push('Drifted files ' + result.driftedFiles.join(', '));
  }
  return lines.join('\n');
}
