import { execFile } from 'node:child_process';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { ChangedScope, LineRange } from '../types.js';
import { resolveGitCommonDirectory } from './git-common-dir.js';
import { withoutReceiptSigningKeys } from './signing-env.js';

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd, env: withoutReceiptSigningKeys(process.env), maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}

const retryableReadArgs = ['worktree', 'list', '--porcelain', '-z'];
const failedRead = 'fatal: failed to read ';
const failedReadStart = /(?<![^\n])fatal: failed to read /g;
const diagnosticInPath = /\n(?:fatal|error|warning|hint): /;
const unfinishedCommondirPath = /(?:^|\/)worktrees\/[^/]+\/commondir$/;
const missingLockedRead = /^fatal: failed to read '(.+)\/worktrees\/([^/]+)\/locked': No such file or directory\n$/;
const lockedPathLineBreak = /[\0\r\n\v\f\u0085\u2028\u2029]/;

function readsMissingWorktreeLock(stderr: string): boolean {
  const match = missingLockedRead.exec(stderr);
  const commonDirectory = match?.[1];
  const worktreeId = match?.[2];
  return (commonDirectory === '.git' || commonDirectory?.startsWith('/') === true)
    && commonDirectory !== undefined && !lockedPathLineBreak.test(commonDirectory)
    && worktreeId !== undefined && worktreeId !== '.' && worktreeId !== '..'
    && !lockedPathLineBreak.test(worktreeId);
}

function isDirectory(path: string): Promise<boolean> {
  return lstat(path).then((stats) => stats.isDirectory(), () => false);
}

async function readsUnfinishedCommondir(cwd: string, stderr: string): Promise<boolean> {
  const message = stderr.replace(/\n$/, '');
  const end = message.lastIndexOf('/commondir') + '/commondir'.length;
  if (!/^(?:: [^\n]*)?$/.test(message.slice(end))) return false;
  const throughPath = message.slice(0, end);
  let commonDirectory: Promise<string | undefined> | undefined;
  for (const { index } of throughPath.matchAll(failedReadStart)) {
    const path = throughPath.slice(index + failedRead.length);
    if (!unfinishedCommondirPath.test(path)) continue;
    if (!diagnosticInPath.test(path)) return true;
    const inCommonDirectory = path.startsWith('.git/worktrees/');
    const root = inCommonDirectory ? await (commonDirectory ??= resolveGitCommonDirectory(cwd, runGit)) : cwd;
    const relativePath = inCommonDirectory ? path.slice('.git/'.length) : path;
    if (root !== undefined && await isDirectory(resolve(root, dirname(relativePath)))) return true;
  }
  return false;
}

async function isUnfinishedWorktreeRead(cwd: string, error: unknown): Promise<boolean> {
  return error instanceof Error && 'code' in error && error.code === 128
    && 'stderr' in error && typeof error.stderr === 'string'
    && (readsMissingWorktreeLock(error.stderr) || await readsUnfinishedCommondir(cwd, error.stderr));
}

export async function execGit(cwd: string, callerArgs: readonly string[]): Promise<string> {
  const args = [...callerArgs];
  const retryable = args.length === retryableReadArgs.length
    && retryableReadArgs.every((arg, index) => args[index] === arg);
  for (const delayMs of retryable ? [10, 30] : []) {
    try {
      return await runGit(cwd, args);
    } catch (error) {
      if (!await isUnfinishedWorktreeRead(cwd, error)) throw error;
      await delay(delayMs);
    }
  }
  return runGit(cwd, args);
}

export async function gitWorktreeRoot(cwd: string): Promise<string> {
  return (await execGit(cwd, ['rev-parse', '--show-toplevel'])).replace(/\r?\n$/, '');
}

export async function gitPrimaryRepoRoot(repoRoot: string): Promise<string | undefined> {
  const canonicalRoot = await realpath(repoRoot).catch(() => undefined);
  if (canonicalRoot === undefined) return undefined;
  const [rawGitDir, rawCommonDir] = await Promise.all([
    execGit(canonicalRoot, ['rev-parse', '--git-dir'])
      .then((value) => value.replace(/\r?\n$/, ''))
      .catch(() => undefined),
    execGit(canonicalRoot, ['rev-parse', '--git-common-dir'])
      .then((value) => value.replace(/\r?\n$/, ''))
      .catch(() => undefined),
  ]);
  if (!rawGitDir || !rawCommonDir) return undefined;
  const [canonicalGitDir, canonicalCommonDir] = await Promise.all([
    realpath(resolve(canonicalRoot, rawGitDir)).catch(() => undefined),
    realpath(resolve(canonicalRoot, rawCommonDir)).catch(() => undefined),
  ]);
  if (canonicalGitDir === undefined || canonicalCommonDir === undefined) return undefined;
  if (basename(canonicalCommonDir) !== '.git') return undefined;
  if (canonicalGitDir === canonicalCommonDir || dirname(canonicalGitDir) !== join(canonicalCommonDir, 'worktrees')) {
    return undefined;
  }
  const rawBacklink = await readFile(join(canonicalGitDir, 'gitdir'), 'utf8')
    .then((value) => value.replace(/\r?\n$/, ''))
    .catch(() => undefined);
  if (!rawBacklink) return undefined;
  const resolvedBacklink = resolve(canonicalGitDir, rawBacklink);
  const backlinkWorktree = basename(resolvedBacklink) === '.git' ? dirname(resolvedBacklink) : resolvedBacklink;
  const canonicalBacklink = await realpath(backlinkWorktree).catch(() => undefined);
  if (canonicalBacklink !== canonicalRoot) return undefined;
  const isBare = await execGit(canonicalCommonDir, ['config', '--get', '--bool', 'core.bare'])
    .then((value) => value.trim() === 'true')
    .catch(() => false);
  if (isBare) return undefined;
  const primaryRoot = await realpath(dirname(canonicalCommonDir)).catch(() => undefined);
  return primaryRoot === undefined || primaryRoot === canonicalRoot ? undefined : primaryRoot;
}

const gitPathEscapes: Readonly<Record<string, string>> = {
  a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r', '"': '"', '\\': '\\',
};

function decodeGitPath(path: string): string {
  if (!path.startsWith('"') || !path.endsWith('"')) return path;
  return path.slice(1, -1).replace(/(?:\\[0-7]{3})+|\\(.)/g, (escape: string, character?: string) => {
    if (character !== undefined) return gitPathEscapes[character] ?? escape;
    const bytes = [...escape.matchAll(/\\([0-7]{3})/g)].map(([, octal]) => Number.parseInt(octal ?? '', 8));
    return Buffer.from(bytes).toString('utf8');
  });
}

export function parseUnifiedDiff(diffText: string): Map<string, LineRange[]> {
  const files = new Map<string, LineRange[]>();
  let header = '';
  let path: string | undefined;
  let targetLine: number | undefined;
  let renamedPath: string | undefined;

  for (const line of diffText.split('\n')) {
    if (line.startsWith('diff --git ')) {
      header = line.slice('diff --git '.length);
      path = undefined;
      targetLine = undefined;
      renamedPath = undefined;
    } else if (line.startsWith('rename to ') || line.startsWith('copy to ')) {
      renamedPath = decodeGitPath(line.slice(line.indexOf(' to ') + 4));
    } else if (targetLine === undefined && line.startsWith('+++ ')) {
      const destination = line.slice(4).split('\t', 1)[0];
      if (destination !== undefined && destination !== '/dev/null') {
        const decoded = decodeGitPath(destination);
        const source = destination.replace(/^("?)b\//, '$1a/');
        const prefixed = renamedPath === undefined
          ? header === `${source} ${destination}`
          : decoded.slice(2) === renamedPath;
        path = decoded.startsWith('b/') && prefixed ? decoded.slice(2) : decoded;
      }
    } else if (path !== undefined) {
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (hunk?.[1] !== undefined) {
        targetLine = Number(hunk[1]);
      } else if (targetLine !== undefined && line.startsWith('+')) {
        const ranges = files.get(path) ?? [];
        const previous = ranges.at(-1);
        if (previous?.end === targetLine - 1) {
          ranges[ranges.length - 1] = { start: previous.start, end: targetLine };
        } else {
          ranges.push({ start: targetLine, end: targetLine });
          files.set(path, ranges);
        }
        targetLine++;
      } else if (targetLine !== undefined && line.startsWith(' ')) {
        targetLine++;
      }
    }
  }

  return files;
}

export async function computeChangedScope(worktreeRoot: string, baseRef = 'HEAD'): Promise<ChangedScope> {
  const baseSha = (await execGit(worktreeRoot, [
    'rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`,
  ])).trim();
  const diffArgs = [
    '-c', 'diff.autoRefreshIndex=false',
    'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames',
    '--src-prefix=a/', '--dst-prefix=b/',
  ];
  const [numstat, diff, untrackedNames] = await Promise.all([
    execGit(worktreeRoot, [...diffArgs, '--numstat', '-z', baseSha, '--']),
    execGit(worktreeRoot, [...diffArgs, '--unified=0', '--inter-hunk-context=0', baseSha, '--']),
    execGit(worktreeRoot, ['ls-files', '--others', '--exclude-standard', '-z']),
  ]);

  const untracked = untrackedNames.split('\0').filter(Boolean);
  const tracked = numstat.split('\0').filter(Boolean).map((row) => row.replace(/^[\d-]+\t[\d-]+\t/, ''));
  const changedFiles = [...new Set([...tracked, ...untracked])].sort();
  const changedLines = parseUnifiedDiff(diff);
  for (const file of untracked) {
    const path = join(worktreeRoot, file);
    if (!(await lstat(path)).isFile()) continue;
    const bytes = await readFile(path);
    if (bytes.length === 0 || bytes.includes(0)) continue;
    const lines = bytes.toString('utf8').split('\n');
    const count = lines.length - (lines.at(-1) === '' ? 1 : 0);
    changedLines.set(file, [{ start: 1, end: count }]);
  }

  return {
    baseRef,
    baseSha,
    changedFiles,
    changedLines,
  };
}

export async function computeModelTriggerPaths(worktreeRoot: string, baseSha: string): Promise<readonly string[]> {
  const nameDiff = ['-c', 'diff.autoRefreshIndex=false', 'diff', '--name-only', '--no-renames', '--no-ext-diff', '-z'];
  const [committed, staged, unstaged, untracked] = await Promise.all([
    execGit(worktreeRoot, [...nameDiff, `${baseSha}..HEAD`, '--']).catch(() => ''),
    execGit(worktreeRoot, [...nameDiff, '--cached', 'HEAD', '--']).catch(() => ''),
    execGit(worktreeRoot, [...nameDiff, '--']).catch(() => ''),
    execGit(worktreeRoot, ['ls-files', '--others', '--exclude-standard', '-z']).catch(() => ''),
  ]);
  return [
    ...new Set([
      ...committed.split('\0').filter(Boolean),
      ...staged.split('\0').filter(Boolean),
      ...unstaged.split('\0').filter(Boolean),
      ...untracked.split('\0').filter(Boolean),
    ]),
  ].sort();
}
