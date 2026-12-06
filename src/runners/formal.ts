import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdtemp, readdir, realpath, rm, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify, stripVTControlCharacters } from 'node:util';
import { ensureDir, readJsonIfExists, resolveCacheRoot } from '../core/cache.js';
import { execGit } from '../core/git.js';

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

async function discoverModels(dirs: readonly string[]) {
  const visited = new Set<string>();
  const models = new Set<string>();
  const manifests = new Set<string>();
  async function visit(dir: string): Promise<void> {
    if (visited.has(dir)) return;
    visited.add(dir);
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory() && entry.name !== '.git' && entry.name !== 'node_modules') await visit(path);
      if (!entry.isFile()) continue;
      if (entry.name.endsWith('.qnt')) models.add(path);
      if (entry.name === 'manifest.json') manifests.add(path);
    }
  }
  for (const dir of dirs) await visit(await realpath(dir));
  return { models, manifests };
}

function manifestSpecs(data: unknown, path: string, models: ReadonlySet<string>): FormalSpec[] {
  const invalid = (detail: string) => new Error(path + ': ' + detail);
  const manifest = typeof data === 'object' && data !== null && 'specs' in data ? data.specs : data;
  if (!Array.isArray(manifest)) throw invalid('Expected a specs array.');
  const entries: unknown[] = manifest;
  const root = dirname(path);
  return entries.map((entry) => {
    if (typeof entry !== 'object' || entry === null || !('id' in entry) || typeof entry.id !== 'string' || !entry.id.trim()
      || !('file' in entry) || typeof entry.file !== 'string') {
      throw invalid('Each spec needs an id and a file.');
    }
    const file = resolve(root, entry.file);
    const rel = relative(root, file);
    if (rel.startsWith('..' + sep) || isAbsolute(rel) || !models.has(file) || file.endsWith('.broken.qnt')) {
      throw invalid('Invalid model file ' + entry.file);
    }
    const args: string[] = [];
    for (const [flag, value] of [
      ['--main', 'main' in entry ? entry.main : undefined],
      ['--init', 'init' in entry ? entry.init : undefined],
      ['--step', 'step' in entry ? entry.step : undefined],
      ['--invariant', 'invariant' in entry ? entry.invariant : undefined],
    ] satisfies [string, unknown][]) {
      if (value === undefined) continue;
      if (typeof value !== 'string' || !value.trim() || value.startsWith('-') || value.includes('\0')) {
        throw invalid('Invalid value for ' + flag + ' in ' + entry.id);
      }
      args.push(flag, value);
    }
    if ('bounds' in entry) {
      if (typeof entry.bounds !== 'string' || !/^\d+$/.test(entry.bounds) || !Number.isSafeInteger(Number(entry.bounds))) {
        throw invalid('Invalid bounds in ' + entry.id);
      }
      args.push('--max-steps', entry.bounds);
    }
    if ('args' in entry) {
      if (!isStringArray(entry.args) || !entry.args.every(isVerificationArgument)) {
        throw invalid('Expected read-only Quint verification arguments in ' + entry.id);
      }
      args.push(...entry.args);
    }
    const coveredFiles = 'coveredFiles' in entry ? entry.coveredFiles : undefined;
    const syncedCommitSha = 'syncedCommitSha' in entry ? entry.syncedCommitSha : undefined;
    if (coveredFiles !== undefined && !isStringArray(coveredFiles)) throw invalid('Invalid coveredFiles in ' + entry.id);
    if (syncedCommitSha !== undefined && typeof syncedCommitSha !== 'string') throw invalid('Invalid syncedCommitSha in ' + entry.id);
    return { id: entry.id, file, args,
      ...(coveredFiles === undefined ? {} : { coveredFiles }),
      ...(syncedCommitSha === undefined ? {} : { syncedCommitSha }) };
  });
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === 'string' && item.trim() !== '' && !item.includes('\0'));
}

function isVerificationArgument(argument: string): boolean {
  return !argument.startsWith('-') || /^--(?:main|init|step|backend|invariants?|inductive-invariant|temporal|no-invariant|observation|search-observations|max-steps|random-transitions|verbosity)(?:=|$)/.test(argument);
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
  readonly formalDirs: readonly (string | { readonly dir: string })[];
  readonly specId?: string;
  readonly all?: boolean;
  readonly verifyMutants?: boolean;
  readonly executor?: Executor;
}): Promise<FormalRunReport> {
  const root = resolve(options.worktreeRoot);
  try {
    const { models, manifests } = await discoverModels(options.formalDirs.map((dir) =>
      resolve(root, typeof dir === 'string' ? dir : dir.dir)));
    const configured: FormalSpec[] = [];
    for (const path of [...manifests].sort()) configured.push(...manifestSpecs(await readJsonIfExists(path), path, models));
    const configuredFiles = new Set(configured.map(({ file }) => file));
    const specs: FormalSpec[] = [...configured, ...[...models].sort()
      .filter((file) => !file.endsWith('.broken.qnt') && !configuredFiles.has(file))
      .map((file) => ({ id: basename(file, '.qnt'), file, args: [] }))];
    const id = options.all ? undefined : options.specId;
    const selected = id === undefined ? specs : specs.filter((spec) => spec.id === id);
    if (id !== undefined && selected.length !== 1) {
      return { status: 'error', results: [], detail: selected.length === 0 ? 'Unknown Quint spec ' + id
        : 'Ambiguous Quint spec ' + id };
    }
    if (selected.length === 0) return { status: 'inconclusive', results: [], detail: 'No Quint models found.' };
    const results: FormalSpecResult[] = [];
    const executor = options.executor ?? execute;
    let pending: Promise<string[]> | undefined;
    for (const spec of selected) {
      const drift = spec.coveredFiles === undefined || spec.syncedCommitSha === undefined ? undefined
        : await specDrift(root, spec.coveredFiles, spec.syncedCommitSha, () => pending ??= workingFiles(root));
      const binary = await findQuint(root, dirname(spec.file));
      const result = await runSpec(spec, false, root, binary, executor);
      results.push(drift === undefined ? result : {
        ...result, ...drift, status: result.status === 'fail' ? 'fail' : 'drift',
        detail: [result.detail, drift.detail].filter(Boolean).join('\n'),
      });
      const mutant = spec.file.slice(0, -'.qnt'.length) + '.broken.qnt';
      if (options.verifyMutants && models.has(mutant)) {
        results.push(await runSpec({ ...spec, file: mutant }, true, root, binary, executor));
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
