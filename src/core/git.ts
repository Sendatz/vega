import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { lstat, readdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { deflateSync, inflateSync } from 'node:zlib';
import type { ChangedScope, LineRange } from '../types.js';
import { resolveGitCommonDirectory } from './git-common-dir.js';
import { ambientEnv, withAmbientEnv, withoutReceiptSigningKeys } from './signing-env.js';

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd, env: withoutReceiptSigningKeys(ambientEnv()), maxBuffer: 64 * 1024 * 1024,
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

function isBenignInlineConfigPair(pair: string): boolean {
  const eq = pair.indexOf('=');
  if (eq <= 0) return false;
  const key = pair.slice(0, eq).toLowerCase();
  const val = pair.slice(eq + 1);
  if (key === 'user.name' || key === 'user.email') return true;
  if (key === 'commit.gpgsign' || key === 'tag.gpgsign') return val.toLowerCase() === 'false' || val === '0';
  if (key === 'core.hookspath' || key === 'core.attributesfile' || key === 'core.excludesfile') {
    return val === '/dev/null' || val === '';
  }
  if (key === 'gc.auto') return val === '0';
  return false;
}

async function tryExecGitReadOnlyInProcess(initialCwd: string, callerArgs: readonly string[]): Promise<string | undefined> {
  if (!isSystemGitActive() || hasGitEnvOverride() || !hasBenignGitConfigEnv()) return undefined;
  const env = ambientEnv();
  if (env.GIT_SHALLOW_FILE || env.GIT_GRAFT_FILE) return undefined;
  let cwd = initialCwd;
  let startIdx = 0;
  while (
    callerArgs[startIdx] === '--no-replace-objects'
    || callerArgs[startIdx] === '--no-optional-locks'
    || callerArgs[startIdx] === '-c'
    || callerArgs[startIdx] === '-C'
  ) {
    if (callerArgs[startIdx] === '-c') {
      const pair = callerArgs[startIdx + 1];
      if (pair === undefined || !isBenignInlineConfigPair(pair)) return undefined;
      startIdx += 2;
    } else if (callerArgs[startIdx] === '-C') {
      const nextDir = callerArgs[startIdx + 1];
      if (!nextDir) return undefined;
      cwd = resolve(cwd, nextDir);
      startIdx += 2;
    } else {
      startIdx += 1;
    }
  }
  const args = startIdx === 0 ? callerArgs : callerArgs.slice(startIdx);
  const sub = args[0];
  if (sub === 'rev-parse') {
    if (args.length === 2) {
      if (args[1] === '--git-common-dir') {
        const dirs = await resolveLocalGitDirs(cwd);
        if (dirs !== undefined && await realpath(cwd).catch(() => undefined) === cwd) {
          return dirs.commonDir === join(cwd, '.git') ? '.git\n' : `${dirs.commonDir}\n`;
        }
        return undefined;
      }
      if (args[1] === '--git-dir') {
        const dirs = await resolveLocalGitDirs(cwd);
        if (dirs !== undefined && await realpath(cwd).catch(() => undefined) === cwd) {
          return dirs.gitDir === join(cwd, '.git') ? '.git\n' : `${dirs.gitDir}\n`;
        }
        return undefined;
      }
      if (args[1] === '--show-toplevel') {
        const dirs = await resolveLocalGitDirs(cwd);
        const canonical = dirs === undefined ? undefined : await realpath(cwd).catch(() => undefined);
        return canonical !== undefined ? `${canonical}\n` : undefined;
      }
    }
    if (args.length === 3 && args[1] === '--path-format=absolute') {
      if (args[2] === '--git-common-dir') {
        const dirs = await resolveLocalGitDirs(cwd);
        return dirs !== undefined ? `${dirs.commonDir}\n` : undefined;
      }
      if (args[2] === '--git-dir') {
        const dirs = await resolveLocalGitDirs(cwd);
        return dirs !== undefined ? `${dirs.gitDir}\n` : undefined;
      }
    }
    let target: string | undefined;
    if (args.length === 2 && args[1] !== undefined && !args[1].startsWith('-')) {
      target = args[1];
    } else if (args.length === 3 && args[1] === '--verify' && args[2] !== undefined && !args[2].startsWith('-')) {
      target = args[2];
    } else if (args.length === 4 && args[1] === '--verify' && args[2] === '--quiet' && args[3] !== undefined && !args[3].startsWith('-')) {
      target = args[3];
    } else if (args.length === 4 && args[1] === '--verify' && args[2] === '--end-of-options' && args[3] !== undefined) {
      target = args[3];
    }
    if (target !== undefined) {
      if (target.endsWith('^{tree}')) {
        const baseRef = target.slice(0, -'^{tree}'.length);
        if (!baseRef.includes(':') && !baseRef.includes('^') && !baseRef.includes('~')) {
          const commitSha = await tryResolveLooseCommit(cwd, baseRef);
          if (typeof commitSha === 'string') {
            const treeSha = await tryReadLooseCommitTree(cwd, commitSha);
            if (treeSha !== undefined) return `${treeSha}\n`;
          }
        }
        return undefined;
      }
      const commitRef = target.endsWith('^{commit}') ? target.slice(0, -'^{commit}'.length) : target;
      if (!commitRef.includes(':') && !commitRef.includes('^') && !commitRef.includes('~')) {
        const commitSha = await tryResolveLooseCommit(cwd, commitRef);
        if (typeof commitSha === 'string') return `${commitSha}\n`;
      }
    }
    return undefined;
  }
  if (sub === 'config' && args.length === 3 && args[1] === '--get' && args[2] === 'remote.origin.url') {
    const url = readRemoteOriginUrlSync(cwd);
    return url !== undefined && url !== '' ? `${url}\n` : undefined;
  }
  if (
    sub === 'config'
    && (
      (args.length === 2 && (args[1] === 'user.email' || args[1] === 'user.name'))
      || (args.length === 3 && args[1] === '--get' && (args[2] === 'user.email' || args[2] === 'user.name'))
    )
  ) {
    const key = args[args.length - 1];
    const value = readLocalUserIdentitySync(cwd, key === 'user.name' ? 'name' : 'email');
    if (value !== undefined) return `${value}\n`;
  }
  if (
    sub === 'symbolic-ref'
    && ((args.length === 3 && (args[1] === '--quiet' || args[1] === '--short') && args[2] === 'HEAD') || (args.length === 2 && args[1] === 'HEAD'))
  ) {
    const sym = await tryResolveSymbolicRef(cwd, 'HEAD');
    if (typeof sym !== 'string') return undefined;
    if (args[1] === '--short') {
      return sym.startsWith('refs/heads/') ? `${sym.slice('refs/heads/'.length)}\n` : undefined;
    }
    return `${sym}\n`;
  }
  if (sub === 'branch' && args.length === 2 && args[1] === '--show-current') {
    const sym = await tryResolveSymbolicRef(cwd, 'HEAD');
    if (sym === null) return '';
    if (typeof sym === 'string' && sym.startsWith('refs/heads/')) return `${sym.slice('refs/heads/'.length)}\n`;
    return undefined;
  }
  if (sub === 'status' && args.length >= 2) {
    const restFlags = args.slice(1);
    const hasPorcelainV1 = restFlags.includes('--porcelain') || restFlags.includes('--porcelain=v1');
    if (
      hasPorcelainV1
      && restFlags.every((flag) => (
        flag === '--porcelain' || flag === '--porcelain=v1' || flag === '-z'
        || flag === '--untracked-files=all' || flag === '-uall' || flag === '-u' || flag === '--no-renames'
      ))
    ) {
      if (restFlags.includes('-z')) {
        const untrackedAll = restFlags.includes('--untracked-files=all') || restFlags.includes('-uall');
        const fastPorcelain = await tryStatusPorcelainZInProcess(cwd, 'v1', untrackedAll);
        if (fastPorcelain !== undefined) return fastPorcelain;
      }
      if (await tryIsWorktreeCleanAtHead(cwd) === true) return '';
    }
    if (
      restFlags.includes('--porcelain=v2')
      && restFlags.includes('-z')
      && restFlags.includes('--branch')
      && restFlags.includes('--no-renames')
      && restFlags.includes('--untracked-files=all')
      && restFlags.length === 5
    ) {
      return tryStatusPorcelainZInProcess(cwd, 'v2', true);
    }
    return undefined;
  }
  if (
    sub === 'worktree' && args[1] === 'list' && args[2] === '--porcelain'
    && (args.length === 3 || (args.length === 4 && args[3] === '-z'))
  ) {
    const nul = args.length === 4;
    const records = await tryListWorktreeRecordsFast(cwd);
    if (records !== undefined && (nul || records.every((r) => !/[\0\r\n]/.test(r.worktreePath)))) {
      const sep = nul ? '\0' : '\n';
      return records
        .map((r) => `worktree ${r.worktreePath}${sep}HEAD ${r.headSha}${sep}${r.branchRef !== null ? `branch ${r.branchRef}` : 'detached'}${sep}${sep}`)
        .join('');
    }
    return undefined;
  }
  if (sub === 'merge-base') {
    if (args.length === 3 && args[1] !== undefined && args[2] !== undefined && !args[1].startsWith('-') && !args[2].startsWith('-')) {
      const mb = await tryFindUniqueLooseMergeBase(cwd, args[1], args[2]);
      return mb !== undefined ? `${mb}\n` : undefined;
    }
    if (
      args.length === 4 && args[1] === '--all'
      && args[2] !== undefined && args[3] !== undefined && !args[2].startsWith('-') && !args[3].startsWith('-')
    ) {
      const mb = await tryFindLinearLooseMergeBase(cwd, args[2], args[3]);
      return mb !== undefined ? `${mb}\n` : undefined;
    }
    if (args.length === 4 && args[1] === '--is-ancestor' && args[2] !== undefined && args[3] !== undefined) {
      const [anc, desc] = await Promise.all([
        tryResolveLooseCommit(cwd, args[2]),
        tryResolveLooseCommit(cwd, args[3]),
      ]);
      if (typeof anc === 'string' && typeof desc === 'string') {
        const ok = await tryIsLooseCommitAncestor(cwd, anc, desc);
        if (ok === true) return '';
      }
    }
    return undefined;
  }
  if (sub === 'ls-files' && args.length === 2 && args[1] === '-z') {
    const files = await tryListWorktreeFilesFast(cwd, 'tracked');
    if (files !== undefined) return files.length === 0 ? '' : `${files.join('\0')}\0`;
    return undefined;
  }
  if (
    sub === 'ls-files' && (args.length === 3 || (args.length === 4 && args[3] === '-z'))
    && args[1] === '--others' && args[2] === '--exclude-standard'
  ) {
    const files = await tryListWorktreeFilesFast(cwd, 'untracked');
    if (files === undefined) return undefined;
    if (args.length === 4) return files.length === 0 ? '' : `${files.join('\0')}\0`;
    if (files.every((f) => !/[\x00-\x1f\x7f"\\]/.test(f))) {
      return files.length === 0 ? '' : `${files.join('\n')}\n`;
    }
    return undefined;
  }
  if (
    sub === 'ls-files' && args.length === 5
    && args[1] === '--cached' && args[2] === '--others' && args[3] === '--exclude-standard' && args[4] === '-z'
  ) {
    const files = await tryListWorktreeFilesFast(cwd, 'cached-and-others');
    if (files !== undefined) return files.length === 0 ? '' : `${files.join('\0')}\0`;
    return undefined;
  }
  if (
    sub === 'ls-tree' && args.length === 5
    && args[1] === '-r' && args[2] === '-z'
    && (args[3] === '--full-tree' || args[3] === '--name-only')
    && args[4] !== undefined && !args[4].startsWith('-')
  ) {
    return tryListLooseTreeRecursive(cwd, args[4], args[3] === '--name-only', args[3] === '--full-tree');
  }
  if (sub === 'for-each-ref' && args.length === 1) {
    return tryListAllLooseRefsInProcess(cwd);
  }
  if (
    sub === 'for-each-ref' && args.length === 4
    && args[1] === '--format=%(refname)' && args[2] === '--'
    && args[3] !== undefined && args[3].startsWith('refs/') && !/[*?[\s]/.test(args[3])
  ) {
    const resolved = await tryResolveLooseCommit(cwd, args[3]);
    if (typeof resolved === 'string') return `${args[3]}\n`;
    if (resolved === null) return '';
    return undefined;
  }
  return undefined;
}

export async function execGit(cwd: string, callerArgs: readonly string[]): Promise<string> {
  if (isSystemGitActive() && statSync(cwd, { throwIfNoEntry: false }) === undefined) {
    const err = new Error(`spawn git ENOENT`) as NodeJS.ErrnoException;
    err.code = 'ENOENT';
    throw err;
  }
  const args = [...callerArgs];
  const fast = await tryExecGitReadOnlyInProcess(cwd, args);
  if (fast !== undefined) return fast;
  const fastWrite = await tryExecGitWriteInProcess(cwd, args);
  if (fastWrite !== undefined) return fastWrite;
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

function hasGitEnvOverride(): boolean {
  const env = ambientEnv();
  return Boolean(
    env.GIT_DIR || env.GIT_WORK_TREE || env.GIT_COMMON_DIR
    || env.GIT_OBJECT_DIRECTORY || env.GIT_ALTERNATE_OBJECT_DIRECTORIES
    || env.GIT_NAMESPACE || env.GIT_REPLACE_REF_BASE || env.GIT_CEILING_DIRECTORIES,
  );
}

export function resolveLocalGitDirs(
  worktreeRoot: string,
): Promise<{ readonly gitDir: string; readonly commonDir: string } | undefined> {
  return Promise.resolve(resolveLocalGitDirsSync(worktreeRoot));
}

function resolveLocalGitDirsFromCwdSync(
  cwd: string,
): { readonly gitDir: string; readonly commonDir: string } | undefined {
  const direct = resolveLocalGitDirsSync(cwd);
  if (direct !== undefined || hasGitEnvOverride()) return direct;
  let cur: string;
  try {
    cur = realpathSync(cwd);
  } catch {
    return undefined;
  }
  for (;;) {
    const found = resolveLocalGitDirsSync(cur);
    if (found !== undefined) return found;
    if (lstatSync(join(cur, '.git'), { throwIfNoEntry: false }) !== undefined) return undefined;
    const parent = dirname(cur);
    if (parent === cur) return undefined;
    cur = parent;
  }
}

function resolveLocalGitDirsFromCwd(
  cwd: string,
): Promise<{ readonly gitDir: string; readonly commonDir: string } | undefined> {
  return Promise.resolve(resolveLocalGitDirsFromCwdSync(cwd));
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

const benignConfigKeys: ReadonlySet<string> = new Set([
  'core.excludesfile', 'core.attributesfile', 'core.hookspath', 'commit.gpgsign', 'user.name', 'user.email',
]);

function hasBenignGitConfigEnv(env: NodeJS.ProcessEnv = ambientEnv()): boolean {
  if (env.GIT_CONFIG_PARAMETERS) return false;
  if (!env.GIT_CONFIG_COUNT || env.GIT_CONFIG_COUNT === '0') return true;
  const count = Number(env.GIT_CONFIG_COUNT);
  if (!Number.isInteger(count) || count < 0 || count > 16) return false;
  for (let i = 0; i < count; i++) {
    const key = (env[`GIT_CONFIG_KEY_${i}`] ?? '').toLowerCase();
    const val = env[`GIT_CONFIG_VALUE_${i}`] ?? '';
    if (!benignConfigKeys.has(key)) return false;
    if ((key === 'core.excludesfile' || key === 'core.attributesfile') && val !== '/dev/null' && val !== '') {
      return false;
    }
  }
  return true;
}

function resolveObjectsDirs(commonDir: string): readonly string[] | undefined {
  const primary = join(commonDir, 'objects');
  if (statSync(join(primary, 'info', 'alternates'), { throwIfNoEntry: false }) === undefined) return [primary];
  const dirs: string[] = [];
  const seen = new Set<string>();
  const visit = (objDir: string, depth: number): boolean => {
    if (depth > 5 || dirs.length >= 8) return false;
    let canonical: string;
    try {
      canonical = realpathSync(objDir);
    } catch {
      return false;
    }
    if (seen.has(canonical)) return true;
    seen.add(canonical);
    dirs.push(canonical);
    const altPath = join(canonical, 'info', 'alternates');
    if (statSync(altPath, { throwIfNoEntry: false }) === undefined) return true;
    let rawAlt: string;
    try {
      rawAlt = readFileSync(altPath, 'utf8');
    } catch {
      return false;
    }
    for (const rawLine of rawAlt.split('\n')) {
      const line = !rawLine.startsWith('"') && rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (line === '' || line.startsWith('#')) continue;
      const decoded = line.startsWith('"') ? (line.endsWith('"') ? decodeGitPath(line) : undefined) : line;
      if (decoded === undefined) return false;
      const resolved = resolve(canonical, decoded);
      if (!statSync(resolved, { throwIfNoEntry: false })?.isDirectory()) return false;
      if (!visit(resolved, depth + 1)) return false;
    }
    return true;
  };
  return visit(primary, 0) ? dirs : undefined;
}

export async function resolveRepositoryObjectsDirs(
  worktreeRoot: string,
  ignoreReplaceRefs = false,
): Promise<readonly string[] | undefined> {
  const dirs = await resolveLocalGitDirsFromCwd(worktreeRoot);
  if (dirs === undefined) return undefined;
  if (!ignoreReplaceRefs && statSync(join(dirs.commonDir, 'refs', 'replace'), { throwIfNoEntry: false }) !== undefined) {
    return undefined;
  }
  return resolveObjectsDirs(dirs.commonDir);
}

const looseObjectCache = new Map<string, { readonly size: number; readonly mtimeMs: number; readonly data: Buffer }>();

function tryReadLooseObjectFromDirs(objectsDirs: readonly string[], sha: string, maxCompressed = 65_536): Buffer | undefined {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) return undefined;
  for (const dir of objectsDirs) {
    const objPath = join(dir, sha.slice(0, 2), sha.slice(2));
    const st = statSync(objPath, { throwIfNoEntry: false });
    if (!st?.isFile()) continue;
    if (maxCompressed > 0 && st.size > maxCompressed) return undefined;
    const cached = looseObjectCache.get(objPath);
    if (cached !== undefined && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
      return cached.data;
    }
    try {
      const data = inflateSync(readFileSync(objPath));
      if (looseObjectCache.size >= 1024) {
        const oldest = looseObjectCache.keys().next().value;
        if (oldest !== undefined) looseObjectCache.delete(oldest);
      }
      looseObjectCache.set(objPath, { size: st.size, mtimeMs: st.mtimeMs, data });
      return data;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function isLooseCommitInDirs(objectsDirs: readonly string[], sha: string): boolean {
  const raw = tryReadLooseObjectFromDirs(objectsDirs, sha);
  return raw !== undefined && raw.subarray(0, 7).toString('latin1') === 'commit ';
}

export function tryResolveSymbolicRef(worktreeRoot: string, ref = 'HEAD'): Promise<string | null | undefined> {
  const dirs = resolveLocalGitDirsSync(worktreeRoot);
  if (dirs === undefined) return Promise.resolve(undefined);
  if (ref !== 'HEAD' && (!ref.startsWith('refs/') || ref.includes('..') || /[~^:@\\*?[{\s]/.test(ref))) {
    return Promise.resolve(undefined);
  }
  const hasPackedRefs = statSync(join(dirs.commonDir, 'packed-refs'), { throwIfNoEntry: false }) !== undefined;
  const refPath = ref === 'HEAD' ? join(dirs.gitDir, 'HEAD') : join(dirs.commonDir, ref);
  if (!statSync(refPath, { throwIfNoEntry: false })?.isFile()) {
    return Promise.resolve(ref !== 'HEAD' && !hasPackedRefs ? null : undefined);
  }
  let raw: string;
  try {
    raw = readFileSync(refPath, 'utf8');
  } catch {
    return Promise.resolve(undefined);
  }
  const trimmed = raw.replace(/\r?\n$/, '');
  if (trimmed.startsWith('ref: ')) {
    const target = trimmed.slice('ref: '.length);
    return Promise.resolve(target.startsWith('refs/') && !target.includes('..') ? target : undefined);
  }
  return Promise.resolve(/^[0-9a-f]{40}$/.test(trimmed) ? null : undefined);
}

function readLooseCommitParentsInDirs(objectsDirs: readonly string[], sha: string): readonly string[] | undefined {
  const raw = tryReadLooseObjectFromDirs(objectsDirs, sha);
  if (raw === undefined) return undefined;
  const nul = raw.indexOf(0);
  if (nul < 7 || raw.subarray(0, 7).toString('latin1') !== 'commit ') return undefined;
  const body = raw.subarray(nul + 1, Math.min(raw.length, nul + 2048)).toString('latin1');
  const headerBlock = body.split('\n\n', 1)[0] ?? '';
  const parents: string[] = [];
  for (const line of headerBlock.split('\n')) {
    if (line.startsWith('parent ')) {
      const p = line.slice('parent '.length);
      if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(p) || p.length !== sha.length) return undefined;
      parents.push(p);
    }
  }
  return parents;
}

function checkLooseAncestryInDirs(
  objectsDirs: readonly string[],
  ancestorSha: string,
  descendantSha: string,
  maxVisits = 64,
): boolean | undefined {
  if (!isLooseCommitInDirs(objectsDirs, ancestorSha)) return undefined;
  if (ancestorSha === descendantSha) return true;
  const visited = new Set<string>([descendantSha]);
  const queue: string[] = [descendantSha];
  while (queue.length > 0) {
    if (visited.size > maxVisits) return undefined;
    const current = queue.shift();
    if (current === undefined) break;
    const parents = readLooseCommitParentsInDirs(objectsDirs, current);
    if (parents === undefined) return undefined;
    for (const parent of parents) {
      if (parent === ancestorSha) return true;
      if (!visited.has(parent)) {
        visited.add(parent);
        queue.push(parent);
      }
    }
  }
  return false;
}

export async function tryIsLooseCommitAncestor(
  worktreeRoot: string,
  ancestorSha: string,
  descendantSha: string,
  maxVisits = 64,
): Promise<boolean | undefined> {
  if (!/^[0-9a-f]{40}$/.test(ancestorSha) || !/^[0-9a-f]{40}$/.test(descendantSha)) return undefined;
  const dirs = await resolveLocalGitDirs(worktreeRoot);
  if (dirs === undefined) return undefined;
  if (statSync(join(dirs.commonDir, 'refs', 'replace'), { throwIfNoEntry: false }) !== undefined) return undefined;
  if (statSync(join(dirs.commonDir, 'info', 'grafts'), { throwIfNoEntry: false }) !== undefined) return undefined;
  if (statSync(join(dirs.commonDir, 'shallow'), { throwIfNoEntry: false }) !== undefined) return undefined;
  const objectsDirs = resolveObjectsDirs(dirs.commonDir);
  if (objectsDirs === undefined) return undefined;
  return checkLooseAncestryInDirs(objectsDirs, ancestorSha, descendantSha, maxVisits);
}

export async function tryFindUniqueLooseMergeBase(
  worktreeRoot: string,
  refA: string,
  refB: string,
): Promise<string | undefined> {
  const [shaA, shaB] = await Promise.all([
    tryResolveLooseCommit(worktreeRoot, refA),
    tryResolveLooseCommit(worktreeRoot, refB),
  ]);
  if (typeof shaA !== 'string' || typeof shaB !== 'string') return undefined;
  if (shaA === shaB) return shaA;
  const dirs = await resolveLocalGitDirs(worktreeRoot);
  if (dirs === undefined) return undefined;
  if (statSync(join(dirs.commonDir, 'refs', 'replace'), { throwIfNoEntry: false }) !== undefined) return undefined;
  if (statSync(join(dirs.commonDir, 'info', 'grafts'), { throwIfNoEntry: false }) !== undefined) return undefined;
  if (statSync(join(dirs.commonDir, 'shallow'), { throwIfNoEntry: false }) !== undefined) return undefined;
  const objectsDirs = resolveObjectsDirs(dirs.commonDir);
  if (objectsDirs === undefined) return undefined;
  const aInB = checkLooseAncestryInDirs(objectsDirs, shaA, shaB);
  if (aInB === undefined) return undefined;
  if (aInB) return shaA;
  const bInA = checkLooseAncestryInDirs(objectsDirs, shaB, shaA);
  if (bInA === undefined) return undefined;
  if (bInA) return shaB;
  for (const [start, other] of [[shaA, shaB], [shaB, shaA]] as const) {
    let cur: string = start;
    for (let step = 0; step < 8; step++) {
      const parents = readLooseCommitParentsInDirs(objectsDirs, cur);
      if (parents?.length !== 1 || parents[0] === undefined) break;
      const parent = parents[0];
      const hit = checkLooseAncestryInDirs(objectsDirs, parent, other);
      if (hit === undefined) return undefined;
      if (hit) return parent;
      cur = parent;
    }
  }
  return undefined;
}

export async function tryReadLooseCommitTree(worktreeRoot: string, commitSha: string): Promise<string | undefined> {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commitSha)) return undefined;
  const dirs = await resolveLocalGitDirs(worktreeRoot);
  if (dirs === undefined) return undefined;
  if (statSync(join(dirs.commonDir, 'refs', 'replace'), { throwIfNoEntry: false }) !== undefined) return undefined;
  const objectsDirs = resolveObjectsDirs(dirs.commonDir);
  if (objectsDirs === undefined) return undefined;
  return readLooseCommitTreeInDirs(objectsDirs, commitSha);
}

const repoObjectFormatCache = new Map<string, { readonly size: number; readonly mtimeMs: number; readonly fmt: 'sha1' | 'sha256' | undefined }>();

function detectRepoObjectFormatSync(commonDir: string): 'sha1' | 'sha256' | undefined {
  const cfgPath = join(commonDir, 'config');
  const st = statSync(cfgPath, { throwIfNoEntry: false });
  if (!st?.isFile()) return undefined;
  const cached = repoObjectFormatCache.get(cfgPath);
  if (cached !== undefined && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
    return cached.fmt;
  }
  try {
    const cfg = readFileSync(cfgPath, 'utf8');
    const m = /^\s*objectformat\s*=\s*(\S+)\s*$/im.exec(cfg);
    const raw = m?.[1]?.toLowerCase();
    const fmt = !raw ? 'sha1' : (raw === 'sha1' || raw === 'sha256' ? raw : undefined);
    if (repoObjectFormatCache.size >= 256) repoObjectFormatCache.clear();
    repoObjectFormatCache.set(cfgPath, { size: st.size, mtimeMs: st.mtimeMs, fmt });
    return fmt;
  } catch {
    return undefined;
  }
}

function isLooseOnlyRepoFormat(commonDir: string, objectsDirs: readonly string[]): 'sha1' | 'sha256' | undefined {
  if (objectsDirs.length !== 1) return undefined;
  const objDir = objectsDirs[0];
  if (objDir === undefined) return undefined;
  const packDir = join(objDir, 'pack');
  try {
    if (statSync(packDir, { throwIfNoEntry: false })?.isDirectory()) {
      if (readdirSync(packDir).some((name) => name.endsWith('.pack'))) return undefined;
    }
  } catch {
    return undefined;
  }
  return detectRepoObjectFormatSync(commonDir);
}

function peelLooseObjectToCommitInDirs(
  objectsDirs: readonly string[],
  initialOid: string,
  expectedHexLen: number,
  isLooseOnly: () => boolean,
): string | null | undefined {
  let cur = initialOid;
  for (let depth = 0; depth < 8; depth++) {
    if (cur.length !== expectedHexLen || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(cur)) {
      return isLooseOnly() ? null : undefined;
    }
    const raw = tryReadLooseObjectFromDirs(objectsDirs, cur);
    if (raw === undefined) return isLooseOnly() ? null : undefined;
    const nul = raw.indexOf(0);
    if (nul <= 0) return undefined;
    const header = raw.subarray(0, nul).toString('latin1');
    if (header.startsWith('commit ')) return cur;
    if (header.startsWith('blob ') || header.startsWith('tree ')) return null;
    if (header.startsWith('tag ')) {
      const body = raw.subarray(nul + 1, Math.min(raw.length, nul + 1024)).toString('latin1');
      const m = /^object ([0-9a-f]{40}|[0-9a-f]{64})\ntype (commit|tag|tree|blob)\n/.exec(body);
      if (!m?.[1] || !m[2]) return undefined;
      if (m[2] === 'tree' || m[2] === 'blob') return null;
      cur = m[1];
      continue;
    }
    return undefined;
  }
  return undefined;
}

export async function tryResolveLooseCommit(
  worktreeRoot: string,
  ref: string,
  ignoreReplaceRefs = false,
): Promise<string | null | undefined> {
  const dirs = await resolveLocalGitDirsFromCwd(worktreeRoot);
  if (dirs === undefined) return undefined;
  if (!ignoreReplaceRefs && statSync(join(dirs.commonDir, 'refs', 'replace'), { throwIfNoEntry: false }) !== undefined) {
    return undefined;
  }
  const objectsDirs = resolveObjectsDirs(dirs.commonDir);
  if (objectsDirs === undefined) return undefined;
  if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(ref) && isLooseCommitInDirs(objectsDirs, ref)) {
    return ref;
  }
  const repoFmt = detectRepoObjectFormatSync(dirs.commonDir);
  if (repoFmt === undefined) return undefined;
  const expectedHexLen = repoFmt === 'sha256' ? 64 : 40;
  let cachedLooseOnly: boolean | undefined;
  const getLooseOnly = (): boolean => {
    cachedLooseOnly ??= isLooseOnlyRepoFormat(dirs.commonDir, objectsDirs) !== undefined;
    return cachedLooseOnly;
  };
  let cachedHasPackedRefs: boolean | undefined;
  const getHasPackedRefs = (): boolean => {
    cachedHasPackedRefs ??= statSync(join(dirs.commonDir, 'packed-refs'), { throwIfNoEntry: false }) !== undefined;
    return cachedHasPackedRefs;
  };
  if (ref.includes(':') && getLooseOnly()) return null;
  if (ref === 'HEAD^' || ref === 'HEAD~1' || ref === '@^' || ref === '@~1') {
    const headSha = await tryResolveLooseCommit(worktreeRoot, 'HEAD');
    if (typeof headSha !== 'string') return headSha;
    const parents = readLooseCommitParentsInDirs(objectsDirs, headSha);
    if (parents === undefined) return undefined;
    if (parents.length === 0) return null;
    const firstParent = parents[0];
    return firstParent !== undefined && isLooseCommitInDirs(objectsDirs, firstParent) ? firstParent : undefined;
  }
  if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(ref)) {
    if (ref.length === expectedHexLen) {
      return peelLooseObjectToCommitInDirs(objectsDirs, ref, expectedHexLen, getLooseOnly);
    }
    if (
      !getHasPackedRefs() && getLooseOnly()
      && statSync(join(dirs.commonDir, 'refs', 'heads', ref), { throwIfNoEntry: false }) === undefined
      && statSync(join(dirs.commonDir, 'refs', 'tags', ref), { throwIfNoEntry: false }) === undefined
      && statSync(join(dirs.commonDir, 'refs', 'remotes', ref), { throwIfNoEntry: false }) === undefined
    ) {
      return null;
    }
    return undefined;
  }
  let current: string | undefined;
  const normalizedRef = ref === '@' ? 'HEAD' : ref;
  if (normalizedRef === 'HEAD' || (normalizedRef.startsWith('refs/') && !normalizedRef.includes('..') && !/[~^:@\\*?[{\s]/.test(normalizedRef))) {
    current = normalizedRef;
  } else if (
    !getHasPackedRefs() && /^[A-Za-z0-9._/-]+$/.test(normalizedRef) && !normalizedRef.includes('..')
    && statSync(join(dirs.gitDir, normalizedRef), { throwIfNoEntry: false }) === undefined
    && statSync(join(dirs.commonDir, normalizedRef), { throwIfNoEntry: false }) === undefined
    && statSync(join(dirs.commonDir, 'refs', normalizedRef), { throwIfNoEntry: false }) === undefined
  ) {
    if (statSync(join(dirs.commonDir, 'refs', 'heads', normalizedRef), { throwIfNoEntry: false })?.isFile()) {
      current = `refs/heads/${normalizedRef}`;
    } else if (statSync(join(dirs.commonDir, 'refs', 'tags', normalizedRef), { throwIfNoEntry: false })?.isFile()) {
      current = `refs/tags/${normalizedRef}`;
    } else if (statSync(join(dirs.commonDir, 'refs', 'remotes', normalizedRef), { throwIfNoEntry: false })?.isFile()) {
      current = `refs/remotes/${normalizedRef}`;
    } else if (
      /^[0-9a-f]{4,63}$/.test(normalizedRef)
      && normalizedRef.length < expectedHexLen
      && getLooseOnly()
      && objectsDirs[0] !== undefined
      && statSync(join(dirs.commonDir, 'refs', 'remotes', normalizedRef, 'HEAD'), { throwIfNoEntry: false }) === undefined
    ) {
      const bucketDir = join(objectsDirs[0], normalizedRef.slice(0, 2));
      if (!statSync(bucketDir, { throwIfNoEntry: false })?.isDirectory()) return null;
      const prefixRest = normalizedRef.slice(2);
      const matches = readdirSync(bucketDir).filter((name) => name.length === expectedHexLen - 2 && name.startsWith(prefixRest));
      if (matches.length === 0 || matches.length > 1) return null;
      const matched = matches[0];
      return matched !== undefined ? peelLooseObjectToCommitInDirs(objectsDirs, `${normalizedRef.slice(0, 2)}${matched}`, expectedHexLen, () => true) : null;
    } else if (
      !/^[0-9a-f]{4,64}$/.test(normalizedRef)
      && statSync(join(dirs.commonDir, 'refs', 'remotes', normalizedRef, 'HEAD'), { throwIfNoEntry: false }) === undefined
      && getLooseOnly()
    ) {
      return null;
    }
  }
  if (current === undefined) return undefined;
  let refToRead: string = current;
  for (let depth = 0; depth < 5; depth++) {
    const refPath: string = refToRead === 'HEAD' ? join(dirs.gitDir, 'HEAD') : join(dirs.commonDir, refToRead);
    if (!statSync(refPath, { throwIfNoEntry: false })?.isFile()) {
      return refToRead !== 'HEAD' && !getHasPackedRefs() ? null : undefined;
    }
    let raw: string;
    try {
      raw = readFileSync(refPath, 'utf8');
    } catch {
      return undefined;
    }
    const trimmed: string = raw.replace(/\r?\n$/, '');
    if (trimmed.startsWith('ref: ')) {
      const next: string = trimmed.slice('ref: '.length);
      if (!next.startsWith('refs/') || next.includes('..')) return undefined;
      refToRead = next;
      continue;
    }
    if (trimmed.length !== expectedHexLen || !/^[0-9a-f]+$/.test(trimmed)) return null;
    return peelLooseObjectToCommitInDirs(objectsDirs, trimmed, expectedHexLen, getLooseOnly);
  }
  return undefined;
}

export function gitWorktreeRootSync(cwd: string): string | undefined {
  if (hasGitEnvOverride()) return undefined;
  let current: string;
  try {
    current = realpathSync(cwd);
  } catch {
    return undefined;
  }
  for (;;) {
    const dotGitPath = join(current, '.git');
    const dotGit = statSync(dotGitPath, { throwIfNoEntry: false });
    if (dotGit !== undefined) {
      if (dotGit.isDirectory()) {
        const head = lstatSync(join(dotGitPath, 'HEAD'), { throwIfNoEntry: false });
        return head !== undefined && !head.isDirectory() ? current : undefined;
      }
      if (dotGit.isFile()) {
        try {
          const text = readFileSync(dotGitPath, 'utf8');
          if (text.startsWith('gitdir: ')) {
            const target = resolve(current, text.slice('gitdir: '.length).replace(/\r?\n$/, ''));
            const head = lstatSync(join(target, 'HEAD'), { throwIfNoEntry: false });
            return head !== undefined && !head.isDirectory() ? current : undefined;
          }
        } catch {}
      }
      return undefined;
    }
    const parent = dirname(current);
    if (parent === current) return '';
    current = parent;
  }
}

export async function gitWorktreeRoot(cwd: string): Promise<string> {
  if (!hasGitEnvOverride()) {
    const cwdStat = statSync(cwd, { throwIfNoEntry: false });
    if (cwdStat === undefined) {
      const err = new Error(`ENOENT: no such file or directory, '${cwd}'`) as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    }
    if (!cwdStat.isDirectory()) {
      const err = new Error(`ENOTDIR: not a directory, '${cwd}'`) as NodeJS.ErrnoException;
      err.code = 'ENOTDIR';
      throw err;
    }
    const canonical = await realpath(cwd).catch(() => undefined);
    if (canonical !== undefined) {
      let current = canonical;
      for (;;) {
        const dotGitPath = join(current, '.git');
        const dotGit = await stat(dotGitPath).catch(() => undefined);
        if (dotGit !== undefined) {
          if (dotGit.isDirectory()) {
            const head = await lstat(join(dotGitPath, 'HEAD')).catch(() => undefined);
            if (head !== undefined && !head.isDirectory()) return current;
          } else if (dotGit.isFile()) {
            const text = await readFile(dotGitPath, 'utf8').catch(() => '');
            if (text.startsWith('gitdir: ')) {
              const target = resolve(current, text.slice('gitdir: '.length).replace(/\r?\n$/, ''));
              if (statSync(target, { throwIfNoEntry: false }) === undefined) {
                throw new Error(`fatal: not a git repository: ${target}`);
              }
              const head = await lstat(join(target, 'HEAD')).catch(() => undefined);
              if (head !== undefined && !head.isDirectory()) return current;
            }
          }
          break;
        }
        const parent = dirname(current);
        if (parent === current) {
          throw new Error('fatal: not a git repository (or any of the parent directories): .git');
        }
        current = parent;
      }
    }
  }
  return (await execGit(cwd, ['rev-parse', '--show-toplevel'])).replace(/\r?\n$/, '');
}

let cachedSysCfgHasOrigin: boolean | undefined;

function parsePlainLocalOrigin(localCfg: string): string | undefined {
  if (/include|worktreeConfig/i.test(localCfg)) return undefined;
  let inOrigin = false;
  const urls: string[] = [];
  for (const rawLine of localCfg.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    const sec = /^\[([^\]]+)\]$/.exec(trimmed);
    if (sec?.[1] !== undefined) {
      const header = sec[1].trim();
      inOrigin = /^remote\s+"origin"$/i.test(header);
      if (!inOrigin && /origin/i.test(header)) return undefined;
      continue;
    }
    if (!inOrigin) continue;
    if (/^url(?:\s|=|$)/i.test(trimmed)) {
      if (/insteadOf/i.test(localCfg)) return undefined;
      const m = /^url\s*=\s*([^\s"#;\\]+)$/i.exec(trimmed);
      if (!m?.[1]) return undefined;
      urls.push(m[1]);
    }
  }
  if (urls.length === 0) return '';
  return urls.length === 1 ? urls[0] : undefined;
}

export function readRemoteOriginUrlSync(worktreeRoot: string, homeOverride?: string): string | undefined {
  const env = ambientEnv();
  if (hasGitEnvOverride() || !hasBenignGitConfigEnv(env)) return undefined;
  const dotGitPath = join(worktreeRoot, '.git');
  const dotGit = statSync(dotGitPath, { throwIfNoEntry: false });
  let commonDir: string | undefined;
  if (dotGit?.isDirectory()) {
    commonDir = dotGitPath;
  } else if (dotGit?.isFile()) {
    try {
      const text = readFileSync(dotGitPath, 'utf8');
      if (text.startsWith('gitdir: ')) {
        const gitDir = resolve(worktreeRoot, text.slice('gitdir: '.length).replace(/\r?\n$/, ''));
        const commonRaw = statSync(join(gitDir, 'commondir'), { throwIfNoEntry: false })?.isFile()
          ? readFileSync(join(gitDir, 'commondir'), 'utf8').replace(/\r?\n$/, '')
          : undefined;
        commonDir = commonRaw === undefined ? gitDir : resolve(gitDir, commonRaw);
      }
    } catch {}
  }
  if (commonDir === undefined) return undefined;
  let localCfg: string;
  try {
    localCfg = readFileSync(join(commonDir, 'config'), 'utf8');
  } catch {
    return undefined;
  }
  const parsed = parsePlainLocalOrigin(localCfg);
  if (parsed === undefined) return undefined;
  const home = homeOverride ?? env.HOME ?? homedir();
  const globalPaths = env.GIT_CONFIG_GLOBAL !== undefined
    ? (env.GIT_CONFIG_GLOBAL === '/dev/null' || env.GIT_CONFIG_GLOBAL === '' ? [] : [env.GIT_CONFIG_GLOBAL])
    : [join(home, '.gitconfig'), join(env.XDG_CONFIG_HOME ?? join(home, '.config'), 'git', 'config')];
  for (const gp of globalPaths) {
    let g = '';
    try { g = readFileSync(gp, 'utf8'); } catch {}
    if (!g) continue;
    if (/origin/i.test(g)) return undefined;
    if (parsed !== '' && /include|insteadOf/i.test(g)) return undefined;
  }
  return parsed;
}

export async function readRemoteOriginUrlFast(
  worktreeRoot: string,
  homeDir: string,
  env: NodeJS.ProcessEnv = ambientEnv(),
): Promise<string> {
  if (hasBenignGitConfigEnv(env)) {
    let sysHasOrigin = false;
    if (!env.GIT_CONFIG_NOSYSTEM || env.GIT_CONFIG_NOSYSTEM === '0' || env.GIT_CONFIG_NOSYSTEM === 'false') {
      if (env.GIT_CONFIG_SYSTEM !== undefined) {
        if (env.GIT_CONFIG_SYSTEM !== '/dev/null' && env.GIT_CONFIG_SYSTEM !== '') {
          const sys = await readFile(env.GIT_CONFIG_SYSTEM, 'utf8').catch(() => '');
          sysHasOrigin = /origin|include|insteadOf/i.test(sys);
        }
      } else {
        if (cachedSysCfgHasOrigin === undefined) {
          const sys = await readFile('/etc/gitconfig', 'utf8').catch(() => '');
          cachedSysCfgHasOrigin = /origin|include|insteadOf/i.test(sys);
        }
        sysHasOrigin = cachedSysCfgHasOrigin;
      }
    }
    if (!sysHasOrigin) {
      const dirs = await resolveLocalGitDirs(worktreeRoot);
      if (dirs !== undefined) {
        const localCfg = await readFile(join(dirs.commonDir, 'config'), 'utf8').catch(() => undefined);
        if (localCfg !== undefined) {
          const parsed = parsePlainLocalOrigin(localCfg);
          if (parsed !== undefined) {
            const globalPaths = env.GIT_CONFIG_GLOBAL !== undefined
              ? (env.GIT_CONFIG_GLOBAL === '/dev/null' || env.GIT_CONFIG_GLOBAL === '' ? [] : [env.GIT_CONFIG_GLOBAL])
              : [join(homeDir, '.gitconfig'), join(env.XDG_CONFIG_HOME ?? join(homeDir, '.config'), 'git', 'config')];
            const globals = await Promise.all(globalPaths.map((p) => readFile(p, 'utf8').catch(() => '')));
            const safeGlobals = parsed === ''
              ? globals.every((cfg) => !/origin/i.test(cfg))
              : globals.every((cfg) => !/origin|include|insteadOf/i.test(cfg));
            if (safeGlobals) return parsed;
          }
        }
      }
    }
  }
  return execGit(worktreeRoot, ['config', '--get', 'remote.origin.url']).then((value) => value.trim()).catch(() => '');
}

export async function gitPrimaryRepoRoot(repoRoot: string): Promise<string | undefined> {
  const canonicalRoot = await realpath(repoRoot).catch(() => undefined);
  if (canonicalRoot === undefined) return undefined;
  if (!hasGitEnvOverride() && lstatSync(join(canonicalRoot, '.git'), { throwIfNoEntry: false })?.isSymbolicLink()) {
    return undefined;
  }
  const localDirs = await resolveLocalGitDirs(canonicalRoot);
  if (localDirs !== undefined && localDirs.gitDir === localDirs.commonDir) return undefined;
  let canonicalGitDir = localDirs?.gitDir;
  let canonicalCommonDir = localDirs?.commonDir;
  if (canonicalGitDir === undefined || canonicalCommonDir === undefined) {
    if (!hasGitEnvOverride()) {
      let cur = canonicalRoot;
      let sawDotGit = false;
      for (;;) {
        const st = lstatSync(join(cur, '.git'), { throwIfNoEntry: false });
        if (st !== undefined) {
          if (st.isSymbolicLink() || st.isDirectory()) return undefined;
          sawDotGit = true;
          break;
        }
        const parent = dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
      if (!sawDotGit) return undefined;
    }
    const parsed = await execGit(canonicalRoot, ['rev-parse', '--git-dir', '--git-common-dir']).catch(() => undefined);
    const [rawGitDir, rawCommonDir] = parsed === undefined ? [] : parsed.replace(/\r?\n$/, '').split(/\r?\n/);
    if (!rawGitDir || !rawCommonDir) return undefined;
    [canonicalGitDir, canonicalCommonDir] = await Promise.all([
      realpath(resolve(canonicalRoot, rawGitDir)).catch(() => undefined),
      realpath(resolve(canonicalRoot, rawCommonDir)).catch(() => undefined),
    ]);
  }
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
  const env = ambientEnv();
  const configText = !env.GIT_CONFIG_COUNT && !env.GIT_CONFIG_PARAMETERS
    ? await readFile(join(canonicalCommonDir, 'config'), 'utf8').catch(() => '')
    : '';
  const hasNoIncludes = configText !== '' && !/\[(?:include|includeIf)\b/i.test(configText);
  if (hasNoIncludes && /^\s*bare\s*=\s*true\s*$/im.test(configText)) return undefined;
  const definitelyNonBare = hasNoIncludes && /^\s*bare\s*=\s*false\s*$/im.test(configText);
  if (!definitelyNonBare) {
    const isBare = await execGit(canonicalCommonDir, ['config', '--get', '--bool', 'core.bare'])
      .then((value) => value.trim() === 'true')
      .catch(() => false);
    if (isBare) return undefined;
  }
  const primaryRoot = await realpath(dirname(canonicalCommonDir)).catch(() => undefined);
  return primaryRoot === undefined || primaryRoot === canonicalRoot ? undefined : primaryRoot;
}

let cachedSysCfgUnsafeForTree: boolean | undefined;
const unsafeDirectTreeConfig = /\[(?:filter|submodule)\b|^\s*(?:autocrlf|safecrlf|eol|attributesfile|worktree)\s*=|^\s*objectformat\s*=\s*(?!sha1\s*$)|^\s*filemode\s*=\s*false\b/im;
const unsafeLocalTreeConfig = /\[(?:include|includeIf|filter|submodule)\b|^\s*(?:autocrlf|safecrlf|eol|excludesfile|attributesfile|worktree)\s*=|^\s*objectformat\s*=\s*(?!sha1\s*$)|^\s*filemode\s*=\s*false\b/im;
const configChainSafetyCache = new Map<string, { readonly mtimeMs: number; readonly safeNoExcludes: boolean; readonly hasExcludesFile: boolean }>();

function inspectGlobalConfigChainSync(
  filePath: string,
  homeDir: string,
  depth = 0,
): { readonly safeNoExcludes: boolean; readonly hasExcludesFile: boolean } {
  if (depth > 3) return { safeNoExcludes: false, hasExcludesFile: true };
  const st = statSync(filePath, { throwIfNoEntry: false });
  if (st === undefined) return { safeNoExcludes: true, hasExcludesFile: false };
  if (!st.isFile()) return { safeNoExcludes: false, hasExcludesFile: true };
  const cached = configChainSafetyCache.get(filePath);
  if (cached !== undefined && cached.mtimeMs === st.mtimeMs) {
    return { safeNoExcludes: cached.safeNoExcludes, hasExcludesFile: cached.hasExcludesFile };
  }
  let text: string;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch {
    return { safeNoExcludes: false, hasExcludesFile: true };
  }
  if (unsafeDirectTreeConfig.test(text)) {
    const res = { mtimeMs: st.mtimeMs, safeNoExcludes: false, hasExcludesFile: true };
    configChainSafetyCache.set(filePath, res);
    return res;
  }
  let hasExcludesFile = /^\s*excludesfile\s*=/im.test(text);
  let inInclude = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    const sec = /^\[([^\]]+)\]$/.exec(trimmed);
    if (sec?.[1] !== undefined) {
      inInclude = /^include(?:If\b|$)/i.test(sec[1].trim());
      continue;
    }
    if (inInclude && /^path\s*=/i.test(trimmed)) {
      const m = /^path\s*=\s*(.+)$/i.exec(trimmed);
      let rawTarget = m?.[1]?.trim() ?? '';
      if (rawTarget.startsWith('"') && rawTarget.endsWith('"')) rawTarget = decodeGitPath(rawTarget);
      if (!rawTarget || rawTarget.includes('"') || rawTarget.includes(';')) {
        return { safeNoExcludes: false, hasExcludesFile: true };
      }
      const expanded = rawTarget.startsWith('~/') ? join(homeDir, rawTarget.slice(2)) : resolve(dirname(filePath), rawTarget);
      const sub = inspectGlobalConfigChainSync(expanded, homeDir, depth + 1);
      if (!sub.safeNoExcludes) {
        const res = { mtimeMs: st.mtimeMs, safeNoExcludes: false, hasExcludesFile: true };
        configChainSafetyCache.set(filePath, res);
        return res;
      }
      if (sub.hasExcludesFile) hasExcludesFile = true;
    }
  }
  const res = { mtimeMs: st.mtimeMs, safeNoExcludes: true, hasExcludesFile };
  configChainSafetyCache.set(filePath, res);
  return res;
}

interface DiskFileEntry {
  readonly mode: number;
  readonly oid: Buffer;
}

interface DiskTreeWalkState {
  filesSeen: number;
  aborted: boolean;
  readonly files: Map<string, DiskFileEntry>;
}

function computeDiskTreeOid(dirPath: string, prefix: string, isRoot: boolean, state: DiskTreeWalkState): Buffer | null {
  let names: string[];
  try {
    names = readdirSync(dirPath);
  } catch {
    state.aborted = true;
    return null;
  }
  const items: { readonly sortKey: Buffer; readonly record: Buffer }[] = [];
  for (const name of names) {
    if (isRoot && name === '.git') continue;
    if (name === '.git' || name === '.gitignore' || name === '.gitattributes' || name.includes('\0') || name !== name.normalize('NFC')) {
      state.aborted = true;
      return null;
    }
    const full = join(dirPath, name);
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (st === undefined || st.isSymbolicLink()) {
      state.aborted = true;
      return null;
    }
    const relPath = prefix === '' ? name : `${prefix}/${name}`;
    if (st.isDirectory()) {
      const childOid = computeDiskTreeOid(full, relPath, false, state);
      if (state.aborted) return null;
      if (childOid === null) continue;
      items.push({
        sortKey: Buffer.from(`${name}/`, 'utf8'),
        record: Buffer.concat([Buffer.from(`40000 ${name}\0`, 'utf8'), childOid]),
      });
    } else if (st.isFile()) {
      state.filesSeen += 1;
      if (state.filesSeen > 64 || st.size > 524_288) {
        state.aborted = true;
        return null;
      }
      let content: Buffer;
      try {
        content = readFileSync(full);
      } catch {
        state.aborted = true;
        return null;
      }
      const blobOid = createHash('sha1').update(`blob ${content.length}\0`).update(content).digest();
      const execBit = (st.mode & 0o111) !== 0;
      const modeStr = execBit ? '100755' : '100644';
      state.files.set(relPath, { mode: execBit ? 0o100755 : 0o100644, oid: blobOid });
      items.push({
        sortKey: Buffer.from(name, 'utf8'),
        record: Buffer.concat([Buffer.from(`${modeStr} ${name}\0`, 'utf8'), blobOid]),
      });
    } else {
      state.aborted = true;
      return null;
    }
  }
  if (items.length === 0) {
    return isRoot ? createHash('sha1').update('tree 0\0').digest() : null;
  }
  items.sort((a, b) => Buffer.compare(a.sortKey, b.sortKey));
  const body = Buffer.concat(items.map((item) => item.record));
  return createHash('sha1').update(`tree ${body.length}\0`).update(body).digest();
}

function parseDircV2RegularEntries(source: Buffer): Map<string, DiskFileEntry> | undefined {
  if (source.length < 32 || source.subarray(0, 4).toString('latin1') !== 'DIRC') return undefined;
  if (source.readUInt32BE(4) !== 2) return undefined;
  const trailerOffset = source.length - 20;
  const count = source.readUInt32BE(8);
  if (count > 64) return undefined;
  if (!createHash('sha1').update(source.subarray(0, trailerOffset)).digest().equals(source.subarray(trailerOffset))) {
    return undefined;
  }
  const entries = new Map<string, DiskFileEntry>();
  let offset = 12;
  for (let i = 0; i < count; i++) {
    if (offset + 62 >= trailerOffset) return undefined;
    const mode = source.readUInt32BE(offset + 24);
    if (mode !== 0o100644 && mode !== 0o100755) return undefined;
    const flags = source.readUInt16BE(offset + 60);
    if ((flags & 0xf000) !== 0) return undefined;
    const nulPos = source.indexOf(0, offset + 62);
    if (nulPos < 0 || nulPos >= trailerOffset) return undefined;
    const path = source.subarray(offset + 62, nulPos).toString('utf8');
    if (path.includes('\ufffd')) return undefined;
    const oid = Buffer.from(source.subarray(offset + 40, offset + 60));
    entries.set(path, { mode, oid });
    offset += ((nulPos - offset) + 8) & ~7;
  }
  return offset <= trailerOffset ? entries : undefined;
}

function inspectWorktreeConfigSafety(
  dirs: { readonly gitDir: string; readonly commonDir: string },
  env: NodeJS.ProcessEnv,
): Promise<{ readonly safeForCleanCheck: boolean; readonly safeForUntrackedList: boolean }> {
  return Promise.resolve(inspectWorktreeConfigSafetySync(dirs, env));
}

async function inspectSmallWorktreeDiskAndIndex(worktreeRoot: string): Promise<{
  readonly dirs: { readonly gitDir: string; readonly commonDir: string };
  readonly diskTreeHex: string;
  readonly diskFiles: ReadonlyMap<string, DiskFileEntry>;
  readonly indexEntries: ReadonlyMap<string, DiskFileEntry>;
  readonly indexMatchesDisk: boolean;
  readonly safeForUntrackedList: boolean;
} | undefined> {
  const dirs = resolveLocalGitDirsSync(worktreeRoot);
  if (dirs === undefined) return undefined;
  const env = ambientEnv();
  const safety = inspectWorktreeConfigSafetySync(dirs, env);
  if (!safety.safeForCleanCheck) return undefined;
  const indexPath = env.GIT_INDEX_FILE !== undefined ? resolve(worktreeRoot, env.GIT_INDEX_FILE) : join(dirs.gitDir, 'index');
  let rawIndex: Buffer | null = null;
  if (statSync(indexPath, { throwIfNoEntry: false })?.isFile()) {
    try {
      rawIndex = readFileSync(indexPath);
    } catch {
      return undefined;
    }
  }
  const indexEntries = rawIndex === null ? new Map<string, DiskFileEntry>() : parseDircV2RegularEntries(rawIndex);
  if (indexEntries === undefined) return undefined;
  const state: DiskTreeWalkState = { filesSeen: 0, aborted: false, files: new Map() };
  const diskOid = computeDiskTreeOid(worktreeRoot, '', true, state);
  if (state.aborted || diskOid === null) return undefined;
  let indexMatchesDisk = indexEntries.size === state.files.size;
  if (indexMatchesDisk) {
    for (const [relPath, diskEntry] of state.files) {
      const idxEntry = indexEntries.get(relPath);
      if (idxEntry === undefined || idxEntry.mode !== diskEntry.mode || !idxEntry.oid.equals(diskEntry.oid)) {
        indexMatchesDisk = false;
        break;
      }
    }
  }
  if (env.GIT_INDEX_FILE !== undefined && !indexMatchesDisk) return undefined;
  if (!indexMatchesDisk && !safety.safeForUntrackedList) return undefined;
  return {
    dirs,
    diskTreeHex: diskOid.toString('hex'),
    diskFiles: state.files,
    indexEntries,
    indexMatchesDisk,
    safeForUntrackedList: safety.safeForUntrackedList,
  };
}

export async function tryMatchHeadTreeOnDisk(worktreeRoot: string): Promise<string | undefined> {
  const headSha = await tryResolveLooseCommit(worktreeRoot, 'HEAD');
  if (typeof headSha !== 'string') return undefined;
  const headTreeSha = await tryReadLooseCommitTree(worktreeRoot, headSha);
  if (headTreeSha === undefined) return undefined;
  const inspected = await inspectSmallWorktreeDiskAndIndex(worktreeRoot);
  if (inspected === undefined) return undefined;
  return inspected.diskTreeHex === headTreeSha ? headTreeSha : undefined;
}

export async function tryIsWorktreeCleanAtCommit(worktreeRoot: string, commitSha: string): Promise<boolean | undefined> {
  const headSha = await tryResolveLooseCommit(worktreeRoot, 'HEAD');
  if (typeof headSha !== 'string') return undefined;
  if (headSha !== commitSha) return false;
  const commitTreeSha = await tryReadLooseCommitTree(worktreeRoot, commitSha);
  if (commitTreeSha === undefined) return undefined;
  const inspected = await inspectSmallWorktreeDiskAndIndex(worktreeRoot);
  if (inspected === undefined) return undefined;
  return inspected.indexMatchesDisk && inspected.diskTreeHex === commitTreeSha;
}

export async function tryIsWorktreeCleanAtHead(worktreeRoot: string): Promise<boolean | undefined> {
  const headSha = await tryResolveLooseCommit(worktreeRoot, 'HEAD');
  if (typeof headSha !== 'string') return undefined;
  return tryIsWorktreeCleanAtCommit(worktreeRoot, headSha);
}

export async function tryListDirtyWorkingTreePaths(worktreeRoot: string): Promise<readonly string[] | undefined> {
  const headSha = await tryResolveLooseCommit(worktreeRoot, 'HEAD');
  if (typeof headSha !== 'string') return undefined;
  const [headList, inspected] = await Promise.all([
    tryListLooseCommitTreeEntries(worktreeRoot, headSha),
    inspectSmallWorktreeDiskAndIndex(worktreeRoot),
  ]);
  if (headList === undefined || inspected === undefined) return undefined;
  if (!inspected.indexMatchesDisk && !inspected.safeForUntrackedList) return undefined;
  const headMap = new Map<string, string>();
  for (const entry of headList) {
    if (entry.mode !== '100644' && entry.mode !== '100755') return undefined;
    headMap.set(entry.path, `${entry.mode}:${entry.oid}`);
  }
  const indexMap = new Map<string, string>();
  for (const [relPath, entry] of inspected.indexEntries) {
    indexMap.set(relPath, `${entry.mode.toString(8)}:${entry.oid.toString('hex')}`);
  }
  const diskMap = new Map<string, string>();
  for (const [relPath, entry] of inspected.diskFiles) {
    diskMap.set(relPath, `${entry.mode.toString(8)}:${entry.oid.toString('hex')}`);
  }
  const allPaths = new Set<string>([...headMap.keys(), ...indexMap.keys(), ...diskMap.keys()]);
  const dirty: string[] = [];
  for (const relPath of allPaths) {
    const h = headMap.get(relPath);
    const idx = indexMap.get(relPath);
    const d = diskMap.get(relPath);
    if (h !== idx || h !== d || idx !== d) {
      dirty.push(relPath);
    }
  }
  return dirty.sort();
}

export async function tryListWorktreeFilesFast(
  worktreeRoot: string,
  mode: 'tracked' | 'untracked' | 'cached-and-others',
): Promise<readonly string[] | undefined> {
  if (mode === 'tracked' && isSystemGitActive() && !hasGitEnvOverride() && !ambientEnv().GIT_INDEX_FILE) {
    const dirs = resolveLocalGitDirsSync(worktreeRoot);
    if (dirs !== undefined) {
      let canonicalRoot: string | undefined;
      try { canonicalRoot = realpathSync(worktreeRoot); } catch {}
      const isRoot = canonicalRoot !== undefined && (
        dirs.gitDir === dirs.commonDir
          ? dirname(dirs.commonDir) === canonicalRoot
          : lstatSync(join(canonicalRoot, '.git'), { throwIfNoEntry: false })?.isFile() === true
      );
      if (isRoot && statSync(join(dirs.gitDir, 'info', 'sparse-checkout'), { throwIfNoEntry: false }) === undefined
        && detectRepoObjectFormatSync(dirs.commonDir) === 'sha1') {
        const indexPath = join(dirs.gitDir, 'index');
        if (statSync(indexPath, { throwIfNoEntry: false }) === undefined) return [];
        try {
          const raw = readFileSync(indexPath);
          if (raw.length >= 32 && raw.subarray(0, 4).toString('latin1') === 'DIRC' && raw.readUInt32BE(4) === 2) {
            const trailerOffset = raw.length - 20;
            const count = raw.readUInt32BE(8);
            if (count <= 256 && createHash('sha1').update(raw.subarray(0, trailerOffset)).digest().equals(raw.subarray(trailerOffset))) {
              const paths: string[] = [];
              let offset = 12;
              let ok = true;
              for (let i = 0; i < count; i++) {
                if (offset + 62 >= trailerOffset) { ok = false; break; }
                const entryMode = raw.readUInt32BE(offset + 24);
                if (entryMode !== 0o100644 && entryMode !== 0o100755 && entryMode !== 0o120000 && entryMode !== 0o160000) {
                  ok = false; break;
                }
                if ((raw.readUInt16BE(offset + 60) & 0xf000) !== 0) { ok = false; break; }
                const nulPos = raw.indexOf(0, offset + 62);
                if (nulPos < 0 || nulPos >= trailerOffset) { ok = false; break; }
                const p = raw.subarray(offset + 62, nulPos).toString('utf8');
                if (p.includes('\ufffd')) { ok = false; break; }
                paths.push(p);
                offset += ((nulPos - offset) + 8) & ~7;
              }
              if (ok && offset <= trailerOffset) return paths;
            }
          }
        } catch {}
      }
    }
  }
  const inspected = await inspectSmallWorktreeDiskAndIndex(worktreeRoot);
  if (inspected === undefined) return undefined;
  if (mode === 'tracked') {
    return [...inspected.indexEntries.keys()];
  }
  if (!inspected.indexMatchesDisk && !inspected.safeForUntrackedList) return undefined;
  if (mode === 'untracked') {
    if (inspected.indexMatchesDisk) return [];
    const untracked: string[] = [];
    for (const relPath of inspected.diskFiles.keys()) {
      if (!inspected.indexEntries.has(relPath)) untracked.push(relPath);
    }
    return untracked.sort();
  }
  return [...new Set([...inspected.indexEntries.keys(), ...inspected.diskFiles.keys()])].sort();
}

function writeLooseSha1ObjectSync(commonDir: string, payload: Buffer, hashAlg: 'sha1' | 'sha256' = 'sha1'): void {
  const oidHex = createHash(hashAlg).update(payload).digest('hex');
  const bucketDir = join(commonDir, 'objects', oidHex.slice(0, 2));
  const dest = join(bucketDir, oidHex.slice(2));
  if (existsSync(dest)) return;
  mkdirSync(bucketDir, { recursive: true });
  const tmp = join(bucketDir, `tmp_obj_${randomUUID().slice(0, 8)}`);
  writeFileSync(tmp, deflateSync(payload));
  try {
    renameSync(tmp, dest);
  } catch (err) {
    try { unlinkSync(tmp); } catch {}
    if (!existsSync(dest)) throw err;
  }
}

function collectDiskSnapshotPayloads(
  dirPath: string,
  isRoot: boolean,
  state: { filesSeen: number; aborted: boolean; readonly payloads: Buffer[] },
): Buffer | null {
  let names: string[];
  try {
    names = readdirSync(dirPath);
  } catch {
    state.aborted = true;
    return null;
  }
  const items: { readonly sortKey: Buffer; readonly record: Buffer }[] = [];
  for (const name of names) {
    if (isRoot && name === '.git') continue;
    if (name === '.git' || name === '.gitignore' || name === '.gitattributes' || name.includes('\0') || name !== name.normalize('NFC')) {
      state.aborted = true;
      return null;
    }
    const full = join(dirPath, name);
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (st === undefined || st.isSymbolicLink()) {
      state.aborted = true;
      return null;
    }
    if (st.isDirectory()) {
      const childOid = collectDiskSnapshotPayloads(full, false, state);
      if (state.aborted) return null;
      if (childOid === null) continue;
      items.push({
        sortKey: Buffer.from(`${name}/`, 'utf8'),
        record: Buffer.concat([Buffer.from(`40000 ${name}\0`, 'utf8'), childOid]),
      });
    } else if (st.isFile()) {
      state.filesSeen += 1;
      if (state.filesSeen > 64 || st.size > 524_288) {
        state.aborted = true;
        return null;
      }
      let content: Buffer;
      try {
        content = readFileSync(full);
      } catch {
        state.aborted = true;
        return null;
      }
      const blobPayload = Buffer.concat([Buffer.from(`blob ${content.length}\0`, 'latin1'), content]);
      const blobOid = createHash('sha1').update(blobPayload).digest();
      state.payloads.push(blobPayload);
      const modeStr = (st.mode & 0o111) !== 0 ? '100755' : '100644';
      items.push({
        sortKey: Buffer.from(name, 'utf8'),
        record: Buffer.concat([Buffer.from(`${modeStr} ${name}\0`, 'utf8'), blobOid]),
      });
    } else {
      state.aborted = true;
      return null;
    }
  }
  if (items.length === 0) {
    if (!isRoot) return null;
    const emptyTree = Buffer.from('tree 0\0', 'latin1');
    state.payloads.push(emptyTree);
    return createHash('sha1').update(emptyTree).digest();
  }
  items.sort((a, b) => Buffer.compare(a.sortKey, b.sortKey));
  const body = Buffer.concat(items.map((item) => item.record));
  const treePayload = Buffer.concat([Buffer.from(`tree ${body.length}\0`, 'latin1'), body]);
  state.payloads.push(treePayload);
  return createHash('sha1').update(treePayload).digest();
}

export async function tryWriteSnapshotTreeInProcess(worktreeRoot: string): Promise<string | undefined> {
  const fastHead = await tryMatchHeadTreeOnDisk(worktreeRoot);
  if (fastHead !== undefined) return fastHead;
  const dirs = await resolveLocalGitDirs(worktreeRoot);
  if (dirs === undefined) return undefined;
  const localCfg = await readFile(join(dirs.commonDir, 'config'), 'utf8').catch(() => '');
  if (localCfg === '' || /^\s*objectformat\s*=\s*(?!sha1\s*$)/im.test(localCfg)) return undefined;
  const safety = await inspectWorktreeConfigSafety(dirs, ambientEnv());
  if (!safety.safeForCleanCheck || !safety.safeForUntrackedList) return undefined;
  const rawIndex = await readFile(join(dirs.gitDir, 'index')).catch((err: unknown) => {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return null;
    return undefined;
  });
  if (rawIndex === undefined) return undefined;
  if (rawIndex !== null && parseDircV2RegularEntries(rawIndex) === undefined) return undefined;
  const state: { filesSeen: number; aborted: boolean; readonly payloads: Buffer[] } = {
    filesSeen: 0,
    aborted: false,
    payloads: [],
  };
  const rootOid = collectDiskSnapshotPayloads(worktreeRoot, true, state);
  if (state.aborted || rootOid === null) return undefined;
  try {
    for (const payload of state.payloads) {
      writeLooseSha1ObjectSync(dirs.commonDir, payload);
    }
    return rootOid.toString('hex');
  } catch {
    return undefined;
  }
}

export interface LooseRawDiffEntry {
  readonly path: string;
  readonly oldMode: string;
  readonly newMode: string;
  readonly oldBlob: string;
  readonly newBlob: string;
  readonly status: 'A' | 'D' | 'M' | 'T';
}

function readLooseCommitTreeInDirs(objectsDirs: readonly string[], commitSha: string): string | undefined {
  const raw = tryReadLooseObjectFromDirs(objectsDirs, commitSha);
  if (raw === undefined) return undefined;
  const tree = /^commit \d+\0tree ([0-9a-f]{40}|[0-9a-f]{64})\n/.exec(raw.subarray(0, 128).toString('latin1'))?.[1];
  return tree !== undefined && tree.length === commitSha.length ? tree : undefined;
}

function parseLooseTreeMapInDirs(
  objectsDirs: readonly string[],
  treeOid: string,
  allowControlChars = false,
): Map<string, { readonly mode: string; readonly oid: string }> | undefined {
  const raw = tryReadLooseObjectFromDirs(objectsDirs, treeOid, 262_144);
  if (raw === undefined) return undefined;
  const nul = raw.indexOf(0);
  if (nul < 5 || raw.subarray(0, 5).toString('latin1') !== 'tree ') return undefined;
  const oidByteLen = treeOid.length === 64 ? 32 : 20;
  const entries = new Map<string, { readonly mode: string; readonly oid: string }>();
  let offset = nul + 1;
  while (offset < raw.length) {
    const sp = raw.indexOf(0x20, offset);
    if (sp < 0) return undefined;
    const entryNul = raw.indexOf(0x00, sp + 1);
    if (entryNul < 0 || entryNul + 1 + oidByteLen > raw.length) return undefined;
    const rawMode = raw.subarray(offset, sp).toString('latin1');
    if (rawMode === '160000') return undefined;
    const mode = rawMode === '40000' || rawMode === '040000' ? '040000' : rawMode;
    if (mode !== '040000' && mode !== '100644' && mode !== '100755' && mode !== '120000') return undefined;
    const nameBytes = raw.subarray(sp + 1, entryNul);
    if (!allowControlChars) {
      for (const byte of nameBytes) {
        if (byte < 0x20 || byte === 0x7f) return undefined;
      }
    }
    const name = nameBytes.toString('utf8');
    if (name.includes('\ufffd') || name !== name.normalize('NFC')) return undefined;
    const oid = raw.subarray(entryNul + 1, entryNul + 1 + oidByteLen).toString('hex');
    entries.set(name, { mode, oid });
    offset = entryNul + 1 + oidByteLen;
  }
  return entries;
}

function flattenLooseRegularTreeInDirs(
  objectsDirs: readonly string[],
  treeOid: string,
): Map<string, DiskFileEntry> | undefined {
  const files = new Map<string, DiskFileEntry>();
  let visited = 0;
  const walk = (oid: string, prefix: string): boolean => {
    visited += 1;
    if (visited > 128 || files.size > 64) return false;
    const map = parseLooseTreeMapInDirs(objectsDirs, oid);
    if (map === undefined) return false;
    for (const [name, entry] of map) {
      if (name === '.gitignore' || name === '.gitattributes') return false;
      const full = prefix === '' ? name : `${prefix}/${name}`;
      if (entry.mode === '040000') {
        if (!walk(entry.oid, full)) return false;
      } else if (entry.mode === '100644' || entry.mode === '100755') {
        files.set(full, { mode: entry.mode === '100755' ? 0o100755 : 0o100644, oid: Buffer.from(entry.oid, 'hex') });
        if (files.size > 64) return false;
      } else {
        return false;
      }
    }
    return true;
  };
  return walk(treeOid, '') ? files : undefined;
}

function sameDiskEntry(left: DiskFileEntry | undefined, right: DiskFileEntry | undefined): boolean {
  return left !== undefined && right !== undefined && left.mode === right.mode && left.oid.equals(right.oid);
}

export async function tryDiffLooseRawEntries(
  worktreeRoot: string,
  baseCommitSha: string,
  targetTreeOrCommitSha: string,
): Promise<readonly LooseRawDiffEntry[] | undefined> {
  if (!/^[0-9a-f]{40}$/.test(baseCommitSha) || !/^[0-9a-f]{40}$/.test(targetTreeOrCommitSha)) return undefined;
  const dirs = await resolveLocalGitDirs(worktreeRoot);
  if (dirs === undefined) return undefined;
  if (statSync(join(dirs.commonDir, 'refs', 'replace'), { throwIfNoEntry: false }) !== undefined) return undefined;
  const objectsDirs = resolveObjectsDirs(dirs.commonDir);
  if (objectsDirs === undefined) return undefined;
  const treeA = readLooseCommitTreeInDirs(objectsDirs, baseCommitSha);
  if (treeA === undefined) return undefined;
  let treeB = readLooseCommitTreeInDirs(objectsDirs, targetTreeOrCommitSha);
  if (treeB === undefined) {
    const maybeTree = tryReadLooseObjectFromDirs(objectsDirs, targetTreeOrCommitSha, 262_144);
    if (maybeTree !== undefined && maybeTree.subarray(0, 5).toString('latin1') === 'tree ') {
      treeB = targetTreeOrCommitSha;
    }
  }
  if (treeB === undefined) return undefined;
  if (treeA === treeB) return [];
  const zeroOid = '0'.repeat(40);
  const out: LooseRawDiffEntry[] = [];
  let visited = 0;
  const collectSide = (treeOid: string, prefix: string, side: 'A' | 'D'): boolean => {
    visited += 1;
    if (visited > 128 || out.length > 64) return false;
    const map = parseLooseTreeMapInDirs(objectsDirs, treeOid, true);
    if (map === undefined) return false;
    for (const [name, entry] of map) {
      const full = prefix === '' ? name : `${prefix}/${name}`;
      if (entry.mode === '040000') {
        if (!collectSide(entry.oid, full, side)) return false;
      } else if (side === 'A') {
        out.push({ path: full, oldMode: '000000', newMode: entry.mode, oldBlob: zeroOid, newBlob: entry.oid, status: 'A' });
      } else {
        out.push({ path: full, oldMode: entry.mode, newMode: '000000', oldBlob: entry.oid, newBlob: zeroOid, status: 'D' });
      }
    }
    return true;
  };
  const walkPair = (oidA: string, oidB: string, prefix: string): boolean => {
    visited += 1;
    if (visited > 128 || out.length > 64) return false;
    const mapA = parseLooseTreeMapInDirs(objectsDirs, oidA, true);
    const mapB = parseLooseTreeMapInDirs(objectsDirs, oidB, true);
    if (mapA === undefined || mapB === undefined) return false;
    for (const name of new Set([...mapA.keys(), ...mapB.keys()])) {
      const a = mapA.get(name);
      const b = mapB.get(name);
      const full = prefix === '' ? name : `${prefix}/${name}`;
      if (a === undefined && b !== undefined) {
        if (b.mode === '040000') { if (!collectSide(b.oid, full, 'A')) return false; }
        else out.push({ path: full, oldMode: '000000', newMode: b.mode, oldBlob: zeroOid, newBlob: b.oid, status: 'A' });
      } else if (b === undefined && a !== undefined) {
        if (a.mode === '040000') { if (!collectSide(a.oid, full, 'D')) return false; }
        else out.push({ path: full, oldMode: a.mode, newMode: '000000', oldBlob: a.oid, newBlob: zeroOid, status: 'D' });
      } else if (a !== undefined && b !== undefined) {
        if (a.mode === '040000' && b.mode === '040000') {
          if (a.oid !== b.oid && !walkPair(a.oid, b.oid, full)) return false;
        } else if (a.mode === '040000') {
          if (!collectSide(a.oid, full, 'D')) return false;
          out.push({ path: full, oldMode: '000000', newMode: b.mode, oldBlob: zeroOid, newBlob: b.oid, status: 'A' });
        } else if (b.mode === '040000') {
          out.push({ path: full, oldMode: a.mode, newMode: '000000', oldBlob: a.oid, newBlob: zeroOid, status: 'D' });
          if (!collectSide(b.oid, full, 'A')) return false;
        } else if (a.oid !== b.oid || a.mode !== b.mode) {
          const status = (a.mode === '120000') !== (b.mode === '120000') ? 'T' : 'M';
          out.push({ path: full, oldMode: a.mode, newMode: b.mode, oldBlob: a.oid, newBlob: b.oid, status });
        }
      }
    }
    return true;
  };
  if (!walkPair(treeA, treeB, '') || out.length > 64) return undefined;
  out.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  return out;
}

function readLooseBlobBytesInDirs(objectsDirs: readonly string[], oid: string, maxCompressed = 65_536): Buffer | undefined {
  const raw = tryReadLooseObjectFromDirs(objectsDirs, oid, maxCompressed);
  if (raw === undefined) return undefined;
  const nul = raw.indexOf(0);
  if (nul < 5 || raw.subarray(0, 5).toString('latin1') !== 'blob ') return undefined;
  return raw.subarray(nul + 1);
}

export interface LooseCommitTreeEntry {
  readonly path: string;
  readonly mode: string;
  readonly oid: string;
}

export async function tryListLooseCommitTreeEntries(
  worktreeRoot: string,
  refOrSha: string,
): Promise<readonly LooseCommitTreeEntry[] | undefined> {
  const resolved = /^[0-9a-f]{40}$/.test(refOrSha)
    ? refOrSha
    : await tryResolveLooseCommit(worktreeRoot, refOrSha);
  if (typeof resolved !== 'string' || !/^[0-9a-f]{40}$/.test(resolved)) return undefined;
  const dirs = await resolveLocalGitDirsFromCwd(worktreeRoot);
  if (dirs === undefined) return undefined;
  if (statSync(join(dirs.commonDir, 'refs', 'replace'), { throwIfNoEntry: false }) !== undefined) return undefined;
  const objectsDirs = resolveObjectsDirs(dirs.commonDir);
  if (objectsDirs === undefined) return undefined;
  const rootTree = readLooseCommitTreeInDirs(objectsDirs, resolved);
  if (rootTree === undefined) return undefined;
  const out: LooseCommitTreeEntry[] = [];
  let visited = 0;
  const walk = (treeOid: string, prefix: string): boolean => {
    visited += 1;
    if (visited > 512 || out.length > 4096) return false;
    const map = parseLooseTreeMapInDirs(objectsDirs, treeOid, true);
    if (map === undefined) return false;
    for (const [name, entry] of map) {
      const full = prefix === '' ? name : `${prefix}/${name}`;
      if (entry.mode === '040000') {
        if (!walk(entry.oid, full)) return false;
      } else {
        out.push({ path: full, mode: entry.mode, oid: entry.oid });
      }
    }
    return true;
  };
  if (!walk(rootTree, '')) return undefined;
  out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return out;
}

export async function tryReadLooseBlobUtf8ByOid(worktreeRoot: string, blobOid: string): Promise<string | undefined> {
  if (!/^[0-9a-f]{40}$/.test(blobOid)) return undefined;
  const dirs = await resolveLocalGitDirs(worktreeRoot);
  if (dirs === undefined) return undefined;
  const objectsDirs = resolveObjectsDirs(dirs.commonDir);
  if (objectsDirs === undefined) return undefined;
  const bytes = readLooseBlobBytesInDirs(objectsDirs, blobOid, 262_144);
  return bytes === undefined ? undefined : bytes.toString('utf8');
}

export async function tryReadLooseCommitFileUtf8(
  worktreeRoot: string,
  commitSha: string,
  filePath: string,
): Promise<string | undefined> {
  if (!/^[0-9a-f]{40}$/.test(commitSha) || filePath === '' || filePath.startsWith('/')) return undefined;
  const dirs = await resolveLocalGitDirs(worktreeRoot);
  if (dirs === undefined) return undefined;
  if (statSync(join(dirs.commonDir, 'refs', 'replace'), { throwIfNoEntry: false }) !== undefined) return undefined;
  const objectsDirs = resolveObjectsDirs(dirs.commonDir);
  if (objectsDirs === undefined) return undefined;
  let curTree = readLooseCommitTreeInDirs(objectsDirs, commitSha);
  if (curTree === undefined) return undefined;
  const parts = filePath.split('/');
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) return undefined;
    const raw = tryReadLooseObjectFromDirs(objectsDirs, curTree, 262_144);
    if (raw === undefined) return undefined;
    const nul = raw.indexOf(0);
    if (nul < 5 || raw.subarray(0, 5).toString('latin1') !== 'tree ') return undefined;
    let offset = nul + 1;
    let foundOid: string | undefined;
    let foundMode: string | undefined;
    while (offset < raw.length) {
      const sp = raw.indexOf(0x20, offset);
      if (sp < 0) return undefined;
      const entryNul = raw.indexOf(0x00, sp + 1);
      if (entryNul < 0 || entryNul + 21 > raw.length) return undefined;
      const mode = raw.subarray(offset, sp).toString('latin1');
      const name = raw.subarray(sp + 1, entryNul).toString('utf8');
      const oid = raw.subarray(entryNul + 1, entryNul + 21).toString('hex');
      offset = entryNul + 21;
      if (name === part) {
        foundOid = oid;
        foundMode = mode;
        break;
      }
    }
    if (foundOid === undefined || foundMode === undefined) return undefined;
    if (i < parts.length - 1) {
      if (foundMode !== '40000' && foundMode !== '040000') return undefined;
      curTree = foundOid;
    } else {
      if (foundMode === '40000' || foundMode === '040000' || foundMode === '160000') return undefined;
      const bytes = readLooseBlobBytesInDirs(objectsDirs, foundOid, 262_144);
      return bytes === undefined ? undefined : bytes.toString('utf8');
    }
  }
  return undefined;
}

function splitExactDiffLines(bytes: Buffer): readonly string[] | undefined {
  if (bytes.length === 0) return [];
  if (bytes.length > 32_768 || bytes.includes(0)) return undefined;
  const text = bytes.toString('utf8');
  return text.match(/[^\n]*\n|[^\n]+/g) ?? [];
}

function computeLcsLength(a: readonly string[], b: readonly string[]): number {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA -= 1;
    endB -= 1;
  }
  const remA = endA - start + 1;
  const remB = endB - start + 1;
  if (remA === 0 || remB === 0) return start + (a.length - 1 - endA);
  const dp = new Int32Array(remB + 1);
  for (let i = 0; i < remA; i++) {
    let prevDiag = 0;
    const lineA = a[start + i];
    for (let j = 1; j <= remB; j++) {
      const saved = dp[j] ?? 0;
      if (lineA === b[start + j - 1]) {
        dp[j] = prevDiag + 1;
      } else {
        const left = dp[j - 1] ?? 0;
        if (left > saved) dp[j] = left;
      }
      prevDiag = saved;
    }
  }
  return start + (a.length - 1 - endA) + (dp[remB] ?? 0);
}

export async function tryDiffLooseTreeNumstat(
  worktreeRoot: string,
  baseCommitSha: string,
  targetTreeOrCommitSha: string,
): Promise<{ readonly changedFiles: readonly string[]; readonly addedLines: number; readonly deletedLines: number } | undefined> {
  const dirs = await resolveLocalGitDirs(worktreeRoot);
  if (dirs === undefined) return undefined;
  if (statSync(join(worktreeRoot, '.gitattributes'), { throwIfNoEntry: false }) !== undefined) return undefined;
  if (statSync(join(dirs.commonDir, 'info', 'attributes'), { throwIfNoEntry: false }) !== undefined) return undefined;
  const objectsDirs = resolveObjectsDirs(dirs.commonDir);
  if (objectsDirs === undefined) return undefined;
  const rawEntries = await tryDiffLooseRawEntries(worktreeRoot, baseCommitSha, targetTreeOrCommitSha);
  if (rawEntries === undefined || rawEntries.length > 32) return undefined;
  const changedFiles: string[] = [];
  let addedLines = 0;
  let deletedLines = 0;
  for (const entry of rawEntries) {
    changedFiles.push(entry.path);
    if (entry.oldBlob === entry.newBlob) continue;
    const oldBytes = entry.status === 'A' ? Buffer.alloc(0) : readLooseBlobBytesInDirs(objectsDirs, entry.oldBlob);
    const newBytes = entry.status === 'D' ? Buffer.alloc(0) : readLooseBlobBytesInDirs(objectsDirs, entry.newBlob);
    if (oldBytes === undefined || newBytes === undefined) return undefined;
    const oldLines = splitExactDiffLines(oldBytes);
    const newLines = splitExactDiffLines(newBytes);
    if (oldLines === undefined || newLines === undefined || oldLines.length > 250 || newLines.length > 250) {
      return undefined;
    }
    const common = computeLcsLength(oldLines, newLines);
    addedLines += newLines.length - common;
    deletedLines += oldLines.length - common;
  }
  return { changedFiles, addedLines, deletedLines };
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

export interface UniqueAnchorDiffHunk {
  readonly oldIndex: number;
  readonly oldCount: number;
  readonly newIndex: number;
  readonly newCount: number;
}

export function computeUniqueAnchorDiffHunks(
  oldLines: readonly string[],
  newLines: readonly string[],
): readonly UniqueAnchorDiffHunk[] | undefined {
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix += 1;
  let endOld = oldLines.length - 1;
  let endNew = newLines.length - 1;
  while (endOld >= prefix && endNew >= prefix && oldLines[endOld] === newLines[endNew]) {
    endOld -= 1;
    endNew -= 1;
  }
  const oldMidLen = endOld - prefix + 1;
  const newMidLen = endNew - prefix + 1;
  if (oldMidLen === 0 && newMidLen === 0) return [];
  if (oldMidLen > 160 || newMidLen > 160) return undefined;
  const oldMap = new Map<string, { count: number; idx: number }>();
  for (let i = 0; i < oldMidLen; i++) {
    const line = oldLines[prefix + i];
    if (line === undefined) return undefined;
    const prev = oldMap.get(line);
    if (prev !== undefined) prev.count += 1;
    else oldMap.set(line, { count: 1, idx: i });
  }
  const newMap = new Map<string, { count: number; idx: number }>();
  for (let j = 0; j < newMidLen; j++) {
    const line = newLines[prefix + j];
    if (line === undefined) return undefined;
    const prev = newMap.get(line);
    if (prev !== undefined) prev.count += 1;
    else newMap.set(line, { count: 1, idx: j });
  }
  const anchors: { readonly oldIdx: number; readonly newIdx: number }[] = [];
  let prevNewIdx = -1;
  for (let i = 0; i < oldMidLen; i++) {
    const line = oldLines[prefix + i];
    if (line === undefined) return undefined;
    const inNew = newMap.get(line);
    if (inNew === undefined) continue;
    const inOld = oldMap.get(line);
    if (inOld === undefined || inOld.count !== 1 || inNew.count !== 1 || inNew.idx <= prevNewIdx) {
      return undefined;
    }
    prevNewIdx = inNew.idx;
    anchors.push({ oldIdx: i, newIdx: inNew.idx });
  }
  const hunks: UniqueAnchorDiffHunk[] = [];
  let prevO = -1;
  let prevN = -1;
  for (let k = 0; k <= anchors.length; k++) {
    const anchor = anchors[k];
    const curO = anchor !== undefined ? anchor.oldIdx : oldMidLen;
    const curN = anchor !== undefined ? anchor.newIdx : newMidLen;
    const oStart = prevO + 1;
    const nStart = prevN + 1;
    const oLen = curO - oStart;
    const nLen = curN - nStart;
    prevO = curO;
    prevN = curN;
    if (oLen === 0 && nLen === 0) continue;
    const fullOldIdx = prefix + oStart;
    const fullNewIdx = prefix + nStart;
    if (oLen === 0) {
      if ((fullNewIdx > 0 && newLines[fullNewIdx + nLen - 1] === newLines[fullNewIdx - 1])
        || (fullNewIdx + nLen < newLines.length && newLines[fullNewIdx] === newLines[fullNewIdx + nLen])) {
        return undefined;
      }
    } else if (nLen === 0) {
      if ((fullOldIdx > 0 && oldLines[fullOldIdx + oLen - 1] === oldLines[fullOldIdx - 1])
        || (fullOldIdx + oLen < oldLines.length && oldLines[fullOldIdx] === oldLines[fullOldIdx + oLen])) {
        return undefined;
      }
    }
    hunks.push({ oldIndex: fullOldIdx, oldCount: oLen, newIndex: fullNewIdx, newCount: nLen });
  }
  return hunks;
}

async function tryComputeSmallDirtyScope(
  worktreeRoot: string,
  baseRef: string,
  baseSha: string,
  baseTree: string,
  inspected: NonNullable<Awaited<ReturnType<typeof inspectSmallWorktreeDiskAndIndex>>>,
): Promise<ChangedScope | undefined> {
  if (!inspected.safeForUntrackedList) return undefined;
  if (statSync(join(inspected.dirs.commonDir, 'refs', 'replace'), { throwIfNoEntry: false }) !== undefined) return undefined;
  const objectsDirs = resolveObjectsDirs(inspected.dirs.commonDir);
  if (objectsDirs === undefined) return undefined;
  const baseFiles = flattenLooseRegularTreeInDirs(objectsDirs, baseTree);
  if (baseFiles === undefined) return undefined;
  const allPaths = [...new Set([...baseFiles.keys(), ...inspected.diskFiles.keys()])].sort();
  const changedFiles: string[] = [];
  const changedLines = new Map<string, LineRange[]>();
  for (const relPath of allPaths) {
    const baseEntry = baseFiles.get(relPath);
    const diskEntry = inspected.diskFiles.get(relPath);
    if (sameDiskEntry(baseEntry, diskEntry)) continue;
    changedFiles.push(relPath);
    if (diskEntry === undefined) continue;
    if (baseEntry === undefined) {
      const bytes = await readFile(join(worktreeRoot, relPath)).catch(() => undefined);
      if (bytes === undefined || bytes.length > 8000) return undefined;
      if (bytes.length === 0 || bytes.includes(0)) continue;
      const lines = bytes.toString('utf8').split('\n');
      const count = lines.length - (lines.at(-1) === '' ? 1 : 0);
      if (count > 0) changedLines.set(relPath, [{ start: 1, end: count }]);
      continue;
    }
    if (baseEntry.oid.equals(diskEntry.oid)) continue;
    const oldBytes = readLooseBlobBytesInDirs(objectsDirs, baseEntry.oid.toString('hex'));
    if (oldBytes === undefined || oldBytes.length > 16_384 || oldBytes.includes(0)) return undefined;
    const newBytes = await readFile(join(worktreeRoot, relPath)).catch(() => undefined);
    if (newBytes === undefined || newBytes.length > 16_384 || newBytes.includes(0)) return undefined;
    const oldLines = splitExactDiffLines(oldBytes);
    const newLines = splitExactDiffLines(newBytes);
    if (oldLines === undefined || newLines === undefined) return undefined;
    const hunks = computeUniqueAnchorDiffHunks(oldLines, newLines);
    if (hunks === undefined) return undefined;
    const ranges: LineRange[] = [];
    for (const h of hunks) {
      if (h.newCount > 0) {
        ranges.push({ start: h.newIndex + 1, end: h.newIndex + h.newCount });
      }
    }
    if (ranges.length > 0) changedLines.set(relPath, ranges);
  }
  return { baseRef, baseSha, changedFiles, changedLines };
}

export async function computeChangedScope(worktreeRoot: string, baseRef = 'HEAD'): Promise<ChangedScope> {
  const fastBase = await tryResolveLooseCommit(worktreeRoot, baseRef);
  if (fastBase === null) {
    throw new Error(`git rev-parse --verify failed for "${baseRef}"`);
  }
  const baseSha = typeof fastBase === 'string'
    ? fastBase
    : (await execGit(worktreeRoot, ['rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`])).trim();
  const baseTree = await tryReadLooseCommitTree(worktreeRoot, baseSha);
  const inspected = baseTree !== undefined ? await inspectSmallWorktreeDiskAndIndex(worktreeRoot) : undefined;
  if (inspected !== undefined && inspected.indexMatchesDisk && inspected.diskTreeHex === baseTree) {
    return { baseRef, baseSha, changedFiles: [], changedLines: new Map() };
  }
  if (inspected !== undefined && baseTree !== undefined) {
    const fastDirty = await tryComputeSmallDirtyScope(worktreeRoot, baseRef, baseSha, baseTree, inspected);
    if (fastDirty !== undefined) return fastDirty;
  }
  const fastUntracked = inspected !== undefined
    ? [...inspected.diskFiles.keys()].filter((relPath) => !inspected.indexEntries.has(relPath)).sort()
    : await tryListWorktreeFilesFast(worktreeRoot, 'untracked');
  const [rawAndDiff, untrackedNames] = await Promise.all([
    execGit(worktreeRoot, [
      '-c', 'core.quotePath=true', '-c', 'diff.autoRefreshIndex=false',
      'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames',
      '--src-prefix=a/', '--dst-prefix=b/', '--raw', '--unified=0', '--inter-hunk-context=0', baseSha, '--',
    ]),
    fastUntracked !== undefined
      ? Promise.resolve(undefined)
      : execGit(worktreeRoot, ['ls-files', '--others', '--exclude-standard', '-z']),
  ]);

  const untracked = fastUntracked ?? (untrackedNames ?? '').split('\0').filter(Boolean);
  const tracked: string[] = [];
  let diff = '';
  if (rawAndDiff !== '') {
    const rawLines = rawAndDiff.split('\n');
    let idx = 0;
    while (idx < rawLines.length) {
      const line = rawLines[idx];
      if (line === undefined || line === '') {
        idx += 1;
        break;
      }
      if (!line.startsWith(':')) break;
      const tab = line.indexOf('\t');
      if (tab > 0) tracked.push(decodeGitPath(line.slice(tab + 1)));
      idx += 1;
    }
    diff = rawLines.slice(idx).join('\n');
  }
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

export async function tryListWorkingChangedFilesFast(worktreeRoot: string): Promise<string[] | undefined> {
  const [headSha, inspected] = await Promise.all([
    tryResolveLooseCommit(worktreeRoot, 'HEAD'),
    inspectSmallWorktreeDiskAndIndex(worktreeRoot),
  ]);
  if (typeof headSha !== 'string' || inspected === undefined) return undefined;
  if (!inspected.indexMatchesDisk && !inspected.safeForUntrackedList) return undefined;
  if (statSync(join(inspected.dirs.commonDir, 'refs', 'replace'), { throwIfNoEntry: false }) !== undefined) return undefined;
  const objectsDirs = resolveObjectsDirs(inspected.dirs.commonDir);
  if (objectsDirs === undefined) return undefined;
  const headTree = readLooseCommitTreeInDirs(objectsDirs, headSha);
  if (headTree === undefined) return undefined;
  if (inspected.indexMatchesDisk && inspected.diskTreeHex === headTree) return [];
  const headFiles = flattenLooseRegularTreeInDirs(objectsDirs, headTree);
  if (headFiles === undefined) return undefined;
  const union = new Set([...headFiles.keys(), ...inspected.indexEntries.keys(), ...inspected.diskFiles.keys()]);
  const paths: string[] = [];
  for (const relPath of union) {
    const h = headFiles.get(relPath);
    const idx = inspected.indexEntries.get(relPath);
    const d = inspected.diskFiles.get(relPath);
    if (!(sameDiskEntry(h, idx) && sameDiskEntry(idx, d))) {
      paths.push(relPath);
    }
  }
  return paths.sort();
}

export async function computeModelTriggerPaths(worktreeRoot: string, baseSha: string): Promise<readonly string[]> {
  if (/^[0-9a-f]{40}$/.test(baseSha)) {
    const [headSha, inspected] = await Promise.all([
      tryResolveLooseCommit(worktreeRoot, 'HEAD'),
      inspectSmallWorktreeDiskAndIndex(worktreeRoot),
    ]);
    if (typeof headSha === 'string' && inspected !== undefined && inspected.safeForUntrackedList
      && statSync(join(inspected.dirs.commonDir, 'refs', 'replace'), { throwIfNoEntry: false }) === undefined) {
      const objectsDirs = resolveObjectsDirs(inspected.dirs.commonDir);
      if (objectsDirs !== undefined) {
        const baseTree = readLooseCommitTreeInDirs(objectsDirs, baseSha);
        const headTree = headSha === baseSha ? baseTree : readLooseCommitTreeInDirs(objectsDirs, headSha);
        if (baseTree !== undefined && headTree !== undefined) {
          const baseFiles = flattenLooseRegularTreeInDirs(objectsDirs, baseTree);
          const headFiles = headTree === baseTree ? baseFiles : flattenLooseRegularTreeInDirs(objectsDirs, headTree);
          if (baseFiles !== undefined && headFiles !== undefined) {
            const union = new Set([
              ...baseFiles.keys(), ...headFiles.keys(), ...inspected.indexEntries.keys(), ...inspected.diskFiles.keys(),
            ]);
            const paths: string[] = [];
            for (const relPath of union) {
              const b = baseFiles.get(relPath);
              const h = headFiles.get(relPath);
              const idx = inspected.indexEntries.get(relPath);
              const d = inspected.diskFiles.get(relPath);
              if (!(sameDiskEntry(b, h) && sameDiskEntry(h, idx) && sameDiskEntry(idx, d))) {
                paths.push(relPath);
              }
            }
            return paths.sort();
          }
        }
      }
    }
  }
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

const trustedSystemGitDirs: ReadonlySet<string> = new Set(['/usr/bin', '/bin', '/usr/local/bin', '/opt/homebrew/bin']);
const gitRealpathMemo = new Map<string, { readonly ino: number; readonly mtimeMs: number; readonly resolved: string }>();

function resolveGitBinaryInfo(rawPath: string | undefined): { readonly candidate: string; readonly resolved: string } | undefined {
  if (!rawPath || process.platform === 'win32') return undefined;
  for (const dir of rawPath.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, 'git');
    const st = statSync(candidate, { throwIfNoEntry: false });
    if (st?.isFile() && (st.mode & 0o111) !== 0) {
      const cached = gitRealpathMemo.get(candidate);
      if (cached !== undefined && cached.ino === st.ino && cached.mtimeMs === st.mtimeMs) {
        return { candidate, resolved: cached.resolved };
      }
      try {
        const resolved = realpathSync(candidate);
        if (gitRealpathMemo.size > 256) gitRealpathMemo.clear();
        gitRealpathMemo.set(candidate, { ino: st.ino, mtimeMs: st.mtimeMs, resolved });
        return { candidate, resolved };
      } catch {
        return { candidate, resolved: candidate };
      }
    }
  }
  return undefined;
}

function readLocalUserIdentitySync(cwd: string, field: 'name' | 'email'): string | undefined {
  const env = ambientEnv();
  if (!isSystemGitActive() || hasGitEnvOverride() || env.GIT_CONFIG_COUNT || env.GIT_CONFIG_PARAMETERS) return undefined;
  const dirs = resolveLocalGitDirsSync(cwd);
  if (dirs === undefined) return undefined;
  if (dirs.gitDir !== dirs.commonDir && statSync(join(dirs.gitDir, 'config.worktree'), { throwIfNoEntry: false }) !== undefined) {
    return undefined;
  }
  let localCfg = '';
  try {
    localCfg = readFileSync(join(dirs.commonDir, 'config'), 'utf8');
  } catch {
    return undefined;
  }
  const parsed = parsePlainLocalCommitConfig(localCfg);
  if (parsed === undefined) return undefined;
  const value = field === 'name' ? parsed.userName : parsed.userEmail;
  return value !== undefined && value !== '' ? value : undefined;
}

const initialSystemPath = process.env.PATH;
const initialSystemGitInfo = resolveGitBinaryInfo(initialSystemPath);
const initialSystemGitBinary = initialSystemGitInfo?.resolved;
const nodeExecDirPrefix = `${dirname(process.execPath)}${delimiter}`;
const nodePrefixedMatchesSystem = initialSystemPath !== undefined
  && initialSystemGitBinary !== undefined
  && resolveGitBinaryInfo(`${nodeExecDirPrefix}${initialSystemPath}`)?.resolved === initialSystemGitBinary;

function isSystemGitActive(): boolean {
  if (process.platform === 'win32') return false;
  let activePath = ambientEnv().PATH;
  if (nodePrefixedMatchesSystem && activePath !== undefined) {
    while (activePath.startsWith(nodeExecDirPrefix)) {
      activePath = activePath.slice(nodeExecDirPrefix.length);
    }
  }
  if (initialSystemGitInfo !== undefined && activePath === initialSystemPath) return true;
  const info = resolveGitBinaryInfo(activePath);
  if (info === undefined) return false;
  if (initialSystemGitBinary !== undefined && info.resolved === initialSystemGitBinary) return true;
  return trustedSystemGitDirs.has(dirname(info.candidate))
    && /^(?:\/usr\/|\/bin\/|\/opt\/homebrew\/|\/Library\/|\/Applications\/)/.test(info.resolved);
}

function addPatchIdCarry(sum: Buffer, add: Buffer): void {
  let carry = 0;
  for (let i = 0; i < 20; i++) {
    carry += (sum[i] ?? 0) + (add[i] ?? 0);
    sum[i] = carry & 0xff;
    carry >>= 8;
  }
}

const gitQuoteEscapes: Readonly<Record<number, string>> = {
  7: '\\a', 8: '\\b', 9: '\\t', 10: '\\n', 11: '\\v', 12: '\\f', 13: '\\r', 34: '\\"', 92: '\\\\',
};

function quoteGitDiffPath(prefixedPath: string): string {
  const buf = Buffer.from(prefixedPath, 'utf8');
  let needsQuote = false;
  for (const b of buf) {
    if (b < 0x20 || b >= 0x7f || b === 0x22 || b === 0x5c) {
      needsQuote = true;
      break;
    }
  }
  if (!needsQuote) return prefixedPath;
  let out = '"';
  for (const b of buf) {
    const esc = gitQuoteEscapes[b];
    if (esc !== undefined) out += esc;
    else if (b < 0x20 || b >= 0x7f) out += `\\${b.toString(8).padStart(3, '0')}`;
    else out += String.fromCharCode(b);
  }
  return `${out}"`;
}

function stripPatchIdWhitespace(line: string): string {
  return line.replace(/[ \t\r\n\v\f]+/g, '');
}

export async function tryComputeSmallStablePatchId(
  worktreeRoot: string,
  baseCommitSha: string,
  headCommitSha: string,
): Promise<string | undefined> {
  if (!/^[0-9a-f]{40}$/.test(baseCommitSha) || !/^[0-9a-f]{40}$/.test(headCommitSha)) return undefined;
  if (baseCommitSha === headCommitSha) return 'empty';
  const dirs = await resolveLocalGitDirs(worktreeRoot);
  if (dirs === undefined) return undefined;
  if (statSync(join(worktreeRoot, '.gitattributes'), { throwIfNoEntry: false }) !== undefined) return undefined;
  if (statSync(join(dirs.commonDir, 'info', 'attributes'), { throwIfNoEntry: false }) !== undefined) return undefined;
  const localCfg = await readFile(join(dirs.commonDir, 'config'), 'utf8').catch(() => '');
  if (/\[diff\b|interhunkcontext|context\s*=|quotepath/i.test(localCfg)) return undefined;
  const objectsDirs = resolveObjectsDirs(dirs.commonDir);
  if (objectsDirs === undefined) return undefined;
  const rawEntries = await tryDiffLooseRawEntries(worktreeRoot, baseCommitSha, headCommitSha);
  if (rawEntries === undefined || rawEntries.length > 16) return undefined;
  if (rawEntries.length === 0) return 'empty';
  const sum = Buffer.alloc(20);
  for (const entry of rawEntries) {
    const quotedA = quoteGitDiffPath(`a/${entry.path}`);
    const quotedB = quoteGitDiffPath(`b/${entry.path}`);
    if (entry.status === 'A') {
      if (entry.newMode !== '100644' && entry.newMode !== '100755') return undefined;
      const newBytes = readLooseBlobBytesInDirs(objectsDirs, entry.newBlob);
      if (newBytes === undefined || newBytes.length === 0 || newBytes.length > 8000 || newBytes.includes(0)) return undefined;
      const newLines = splitExactDiffLines(newBytes);
      if (newLines === undefined || newLines.length === 0) return undefined;
      const hash = createHash('sha1');
      hash.update(stripPatchIdWhitespace(`diff --git ${quotedA} ${quotedB}`));
      hash.update(stripPatchIdWhitespace(`new file mode ${entry.newMode}`));
      hash.update('---/dev/null');
      hash.update(stripPatchIdWhitespace(`+++ ${quotedB}`));
      for (const line of newLines) hash.update(`+${stripPatchIdWhitespace(line)}`);
      addPatchIdCarry(sum, hash.digest());
    } else if (entry.status === 'D') {
      if (entry.oldMode !== '100644' && entry.oldMode !== '100755') return undefined;
      const oldBytes = readLooseBlobBytesInDirs(objectsDirs, entry.oldBlob);
      if (oldBytes === undefined || oldBytes.length === 0 || oldBytes.length > 8000 || oldBytes.includes(0)) return undefined;
      const oldLines = splitExactDiffLines(oldBytes);
      if (oldLines === undefined || oldLines.length === 0) return undefined;
      const hash = createHash('sha1');
      hash.update(stripPatchIdWhitespace(`diff --git ${quotedA} ${quotedB}`));
      hash.update(stripPatchIdWhitespace(`deleted file mode ${entry.oldMode}`));
      hash.update(stripPatchIdWhitespace(`--- ${quotedA}`));
      hash.update('+++/dev/null');
      for (const line of oldLines) hash.update(`-${stripPatchIdWhitespace(line)}`);
      addPatchIdCarry(sum, hash.digest());
    } else if (entry.status === 'M' && entry.oldMode === entry.newMode && (entry.oldMode === '100644' || entry.oldMode === '100755')) {
      const oldBytes = readLooseBlobBytesInDirs(objectsDirs, entry.oldBlob);
      const newBytes = readLooseBlobBytesInDirs(objectsDirs, entry.newBlob);
      if (oldBytes === undefined || newBytes === undefined) return undefined;
      if (oldBytes.length > 8000 || newBytes.length > 8000 || oldBytes.includes(0) || newBytes.includes(0)) return undefined;
      const oldLines = splitExactDiffLines(oldBytes);
      const newLines = splitExactDiffLines(newBytes);
      if (oldLines === undefined || newLines === undefined) return undefined;
      let prefix = 0;
      while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix += 1;
      let endOld = oldLines.length - 1;
      let endNew = newLines.length - 1;
      while (endOld >= prefix && endNew >= prefix && oldLines[endOld] === newLines[endNew]) {
        endOld -= 1;
        endNew -= 1;
      }
      const oldMid = oldLines.slice(prefix, endOld + 1);
      const newMid = newLines.slice(prefix, endNew + 1);
      if (oldMid.length === 0 && newMid.length === 0) return undefined;
      if (oldMid.length === 0) {
        if ((prefix > 0 && newMid[newMid.length - 1] === newLines[prefix - 1])
          || (endNew + 1 < newLines.length && newMid[0] === newLines[endNew + 1])) return undefined;
      } else if (newMid.length === 0) {
        if ((prefix > 0 && oldMid[oldMid.length - 1] === oldLines[prefix - 1])
          || (endOld + 1 < oldLines.length && oldMid[0] === oldLines[endOld + 1])) return undefined;
      } else {
        const newMidSet = new Set(newMid);
        if (oldMid.some((line) => newMidSet.has(line))) return undefined;
      }
      const hash = createHash('sha1');
      hash.update(stripPatchIdWhitespace(`diff --git ${quotedA} ${quotedB}`));
      hash.update(stripPatchIdWhitespace(`--- ${quotedA}`));
      hash.update(stripPatchIdWhitespace(`+++ ${quotedB}`));
      for (let i = Math.max(0, prefix - 3); i < prefix; i++) {
        hash.update(stripPatchIdWhitespace(oldLines[i] ?? ''));
      }
      for (const line of oldMid) hash.update(`-${stripPatchIdWhitespace(line)}`);
      for (const line of newMid) hash.update(`+${stripPatchIdWhitespace(line)}`);
      for (let i = endOld + 1; i < Math.min(oldLines.length, endOld + 4); i++) {
        hash.update(stripPatchIdWhitespace(oldLines[i] ?? ''));
      }
      addPatchIdCarry(sum, hash.digest());
    } else {
      return undefined;
    }
  }
  return sum.toString('hex');
}

export interface FastWorktreeRecord {
  readonly worktreePath: string;
  readonly headSha: string;
  readonly branchRef: string | null;
}

export async function tryListWorktreeRecordsFast(repoRoot: string): Promise<readonly FastWorktreeRecord[] | undefined> {
  if (!isSystemGitActive() || hasGitEnvOverride() || !hasBenignGitConfigEnv(ambientEnv())) return undefined;
  const dirs = await resolveLocalGitDirs(repoRoot);
  if (dirs === undefined || basename(dirs.commonDir) !== '.git') return undefined;
  if (statSync(join(dirs.commonDir, 'packed-refs'), { throwIfNoEntry: false }) !== undefined) return undefined;
  const cfg = await readFile(join(dirs.commonDir, 'config'), 'utf8').catch(() => '');
  if (cfg === '' || /\[(?:include|includeIf)\b/i.test(cfg) || !/^\s*bare\s*=\s*false\s*$/im.test(cfg)) return undefined;
  const primaryRoot = await realpath(dirname(dirs.commonDir)).catch(() => undefined);
  if (primaryRoot === undefined || !statSync(join(primaryRoot, '.git'), { throwIfNoEntry: false })?.isDirectory()) return undefined;
  const parseHead = async (headFile: string): Promise<{ readonly headSha: string; readonly branchRef: string | null } | undefined> => {
    const raw = await readFile(headFile, 'utf8').catch(() => undefined);
    if (raw === undefined) return undefined;
    const trimmed = raw.replace(/\r?\n$/, '');
    if (trimmed.startsWith('ref: ')) {
      const ref = trimmed.slice('ref: '.length);
      if (!ref.startsWith('refs/heads/') || ref.includes('..')) return undefined;
      const sha = await readFile(join(dirs.commonDir, ref), 'utf8').then((v) => v.replace(/\r?\n$/, ''), () => undefined);
      if (sha === undefined || !/^[0-9a-f]{40}$/.test(sha)) return undefined;
      return { headSha: sha, branchRef: ref };
    }
    return /^[0-9a-f]{40}$/.test(trimmed) ? { headSha: trimmed, branchRef: null } : undefined;
  };
  const primaryHead = await parseHead(join(dirs.commonDir, 'HEAD'));
  if (primaryHead === undefined) return undefined;
  const linked: FastWorktreeRecord[] = [];
  const wtBase = join(dirs.commonDir, 'worktrees');
  if (statSync(wtBase, { throwIfNoEntry: false })?.isDirectory()) {
    const entries = await readdir(wtBase, { withFileTypes: true }).catch(() => undefined);
    if (entries === undefined) return undefined;
    for (const entry of entries) {
      if (!entry.isDirectory()) return undefined;
      const adminDir = join(wtBase, entry.name);
      if (statSync(join(adminDir, 'locked'), { throwIfNoEntry: false }) !== undefined) return undefined;
      const commondirRaw = await readFile(join(adminDir, 'commondir'), 'utf8').catch(() => undefined);
      if (commondirRaw === undefined) return undefined;
      const resolvedCommon = await realpath(resolve(adminDir, commondirRaw.replace(/\r?\n$/, ''))).catch(() => undefined);
      if (resolvedCommon !== dirs.commonDir) return undefined;
      const gitdirRaw = await readFile(join(adminDir, 'gitdir'), 'utf8').catch(() => undefined);
      if (!gitdirRaw) return undefined;
      const dotGitTarget = resolve(adminDir, gitdirRaw.replace(/\r?\n$/, ''));
      if (basename(dotGitTarget) !== '.git' || !statSync(dotGitTarget, { throwIfNoEntry: false })?.isFile()) return undefined;
      const wtRoot = await realpath(dirname(dotGitTarget)).catch(() => undefined);
      if (wtRoot === undefined) return undefined;
      const wtHead = await parseHead(join(adminDir, 'HEAD'));
      if (wtHead === undefined) return undefined;
      linked.push({ worktreePath: wtRoot, ...wtHead });
    }
    linked.sort((a, b) => Buffer.compare(Buffer.from(a.worktreePath, 'utf8'), Buffer.from(b.worktreePath, 'utf8')));
  }
  return [{ worktreePath: primaryRoot, ...primaryHead }, ...linked];
}

export function isSimpleValidBranchName(branch: string): boolean {
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(branch) || branch === 'HEAD') return false;
  if (branch.includes('..') || branch.includes('//') || branch.includes('@{') || branch.endsWith('/') || branch.endsWith('.')) return false;
  return branch.split('/').every((part) => part !== '' && !part.startsWith('.') && !part.endsWith('.lock'));
}

export async function tryAddLinkedWorktreeInProcess(
  repoRoot: string,
  worktreePath: string,
  branchName: string | null,
  baseSha: string,
  options?: { readonly existingBranch?: boolean },
): Promise<boolean> {
  if (!isSystemGitActive() || hasGitEnvOverride() || !hasBenignGitConfigEnv(ambientEnv())) return false;
  if ((branchName !== null && !isSimpleValidBranchName(branchName)) || !/^[0-9a-f]{40}$/.test(baseSha)) return false;
  if (lstatSync(worktreePath, { throwIfNoEntry: false }) !== undefined) return false;
  const parentDir = dirname(worktreePath);
  try {
    if (realpathSync(parentDir) !== parentDir) return false;
  } catch {
    return false;
  }
  const dirs = await resolveLocalGitDirs(repoRoot);
  if (dirs === undefined || basename(dirs.commonDir) !== '.git') return false;
  if (statSync(join(dirs.commonDir, 'packed-refs'), { throwIfNoEntry: false }) !== undefined) return false;
  const localCfg = await readFile(join(dirs.commonDir, 'config'), 'utf8').catch(() => '');
  if (localCfg === '' || unsafeLocalTreeConfig.test(localCfg)) return false;
  const records = await tryListWorktreeRecordsFast(repoRoot);
  if (records === undefined) return false;
  const branchRef = branchName === null ? null : `refs/heads/${branchName}`;
  if (records.some((r) => (branchRef !== null && r.branchRef === branchRef) || r.worktreePath === worktreePath)) return false;
  const refFilePath = branchRef === null ? null : join(dirs.commonDir, branchRef);
  let targetCommitSha = baseSha;
  if (branchRef !== null && refFilePath !== null) {
    if (options?.existingBranch === true) {
      const existingRaw = await readFile(refFilePath, 'utf8').catch(() => undefined);
      if (existingRaw === undefined) return false;
      const trimmed = existingRaw.replace(/\r?\n$/, '');
      if (!/^[0-9a-f]{40}$/.test(trimmed)) return false;
      targetCommitSha = trimmed;
    } else if (lstatSync(refFilePath, { throwIfNoEntry: false }) !== undefined) {
      return false;
    }
  }
  const objectsDirs = resolveObjectsDirs(dirs.commonDir);
  if (objectsDirs === undefined) return false;
  const treeSha = readLooseCommitTreeInDirs(objectsDirs, targetCommitSha);
  if (treeSha === undefined) return false;
  const pendingFiles: {
    readonly relPath: string;
    readonly pathBuf: Buffer;
    readonly exec: boolean;
    readonly oidBuf: Buffer;
    readonly bytes: Buffer;
  }[] = [];
  const dirsToCreate: string[] = [];
  let visited = 0;
  const walk = (oid: string, prefix: string): boolean => {
    visited += 1;
    if (visited > 128 || pendingFiles.length > 64) return false;
    const raw = tryReadLooseObjectFromDirs(objectsDirs, oid, 262_144);
    if (raw === undefined) return false;
    const nul = raw.indexOf(0);
    if (nul < 5 || raw.subarray(0, 5).toString('latin1') !== 'tree ') return false;
    const seenLower = new Set<string>();
    let offset = nul + 1;
    while (offset < raw.length) {
      const sp = raw.indexOf(0x20, offset);
      if (sp < 0) return false;
      const entryNul = raw.indexOf(0x00, sp + 1);
      if (entryNul < 0 || entryNul + 21 > raw.length) return false;
      const mode = raw.subarray(offset, sp).toString('latin1');
      const nameBytes = raw.subarray(sp + 1, entryNul);
      if (nameBytes.length === 0) return false;
      for (const b of nameBytes) {
        if (b < 0x20 || b >= 0x7f || b === 0x2f) return false;
      }
      const name = nameBytes.toString('latin1');
      if (name === '.' || name === '..' || name === '.git' || name === '.gitignore' || name === '.gitattributes') return false;
      const lower = name.toLowerCase();
      if (seenLower.has(lower)) return false;
      seenLower.add(lower);
      const oidBuf = Buffer.from(raw.subarray(entryNul + 1, entryNul + 21));
      const oidHex = oidBuf.toString('hex');
      offset = entryNul + 21;
      const rel = prefix === '' ? name : `${prefix}/${name}`;
      if (mode === '40000' || mode === '040000') {
        dirsToCreate.push(rel);
        if (!walk(oidHex, rel)) return false;
      } else if (mode === '100644' || mode === '100755') {
        if (pendingFiles.length >= 64) return false;
        const bytes = readLooseBlobBytesInDirs(objectsDirs, oidHex, 262_144);
        if (bytes === undefined || bytes.length > 524_288) return false;
        pendingFiles.push({
          relPath: rel,
          pathBuf: Buffer.from(rel, 'latin1'),
          exec: mode === '100755',
          oidBuf,
          bytes,
        });
      } else {
        return false;
      }
    }
    return true;
  };
  if (!walk(treeSha, '')) return false;
  pendingFiles.sort((a, b) => Buffer.compare(a.pathBuf, b.pathBuf));
  const wtBase = join(dirs.commonDir, 'worktrees');
  mkdirSync(wtBase, { recursive: true });
  const rawBaseId = basename(worktreePath).replace(/[^A-Za-z0-9._-]+/g, '-') || 'wt';
  let adminId = rawBaseId;
  let suffix = 1;
  while (existsSync(join(wtBase, adminId))) {
    adminId = `${rawBaseId}-${suffix++}`;
  }
  const wtAdmin = join(wtBase, adminId);
  if (refFilePath !== null && options?.existingBranch !== true) {
    mkdirSync(dirname(refFilePath), { recursive: true });
    writeFileSync(refFilePath, `${targetCommitSha}\n`);
  }
  mkdirSync(wtAdmin, { recursive: true });
  mkdirSync(worktreePath, { recursive: true });
  writeFileSync(join(wtAdmin, 'gitdir'), `${join(worktreePath, '.git')}\n`);
  writeFileSync(join(wtAdmin, 'commondir'), '../..\n');
  writeFileSync(join(wtAdmin, 'HEAD'), branchRef === null ? `${targetCommitSha}\n` : `ref: ${branchRef}\n`);
  writeFileSync(join(worktreePath, '.git'), `gitdir: ${wtAdmin}\n`);
  for (const dirRel of dirsToCreate) {
    mkdirSync(join(worktreePath, dirRel), { recursive: true });
  }
  const entryBuffers: Buffer[] = [];
  for (const file of pendingFiles) {
    const fullPath = join(worktreePath, file.relPath);
    writeFileSync(fullPath, file.bytes, { mode: file.exec ? 0o755 : 0o644 });
    const st = lstatSync(fullPath, { bigint: true });
    const entryLen = (62 + file.pathBuf.length + 8) & ~7;
    const entry = Buffer.alloc(entryLen);
    entry.writeUInt32BE(Number(st.ctimeNs / 1_000_000_000n) >>> 0, 0);
    entry.writeUInt32BE(Number(st.ctimeNs % 1_000_000_000n) >>> 0, 4);
    entry.writeUInt32BE(Number(st.mtimeNs / 1_000_000_000n) >>> 0, 8);
    entry.writeUInt32BE(Number(st.mtimeNs % 1_000_000_000n) >>> 0, 12);
    entry.writeUInt32BE(Number(st.dev & 0xffffffffn) >>> 0, 16);
    entry.writeUInt32BE(Number(st.ino & 0xffffffffn) >>> 0, 20);
    entry.writeUInt32BE(file.exec ? 0o100755 : 0o100644, 24);
    entry.writeUInt32BE(Number(st.uid & 0xffffffffn) >>> 0, 28);
    entry.writeUInt32BE(Number(st.gid & 0xffffffffn) >>> 0, 32);
    entry.writeUInt32BE(Number(st.size & 0xffffffffn) >>> 0, 36);
    file.oidBuf.copy(entry, 40);
    entry.writeUInt16BE(Math.min(file.pathBuf.length, 0x0fff), 60);
    file.pathBuf.copy(entry, 62);
    entryBuffers.push(entry);
  }
  const header = Buffer.alloc(12);
  header.write('DIRC', 0, 'latin1');
  header.writeUInt32BE(2, 4);
  header.writeUInt32BE(pendingFiles.length, 8);
  const body = Buffer.concat([header, ...entryBuffers]);
  const trailer = createHash('sha1').update(body).digest();
  writeFileSync(join(wtAdmin, 'index'), Buffer.concat([body, trailer]));
  return true;
}

export async function tryRemoveLinkedWorktreeInProcess(
  repoRoot: string,
  worktreePath: string,
  options: { readonly force: boolean; readonly forceDeleteBranch?: string },
): Promise<boolean> {
  if (!isSystemGitActive() || hasGitEnvOverride() || !hasBenignGitConfigEnv(ambientEnv())) return false;
  const dirs = await resolveLocalGitDirs(repoRoot);
  if (dirs === undefined || basename(dirs.commonDir) !== '.git') return false;
  if (statSync(join(dirs.commonDir, 'packed-refs'), { throwIfNoEntry: false }) !== undefined) return false;
  const dotGitFile = join(worktreePath, '.git');
  if (!lstatSync(dotGitFile, { throwIfNoEntry: false })?.isFile()) return false;
  const dotGitRaw = await readFile(dotGitFile, 'utf8').catch(() => '');
  if (!dotGitRaw.startsWith('gitdir: ')) return false;
  const wtAdmin = resolve(worktreePath, dotGitRaw.slice('gitdir: '.length).replace(/\r?\n$/, ''));
  const wtBase = join(dirs.commonDir, 'worktrees');
  if (dirname(wtAdmin) !== wtBase || statSync(join(wtAdmin, 'locked'), { throwIfNoEntry: false }) !== undefined) return false;
  const adminGitdir = await readFile(join(wtAdmin, 'gitdir'), 'utf8').then((v) => v.replace(/\r?\n$/, ''), () => '');
  if (resolve(wtAdmin, adminGitdir) !== dotGitFile) return false;
  if (!options.force) {
    if (await tryIsWorktreeCleanAtHead(worktreePath) !== true) return false;
  }
  await Promise.all([
    rm(worktreePath, { recursive: true, force: true }),
    rm(wtAdmin, { recursive: true, force: true }),
  ]);
  if (options.forceDeleteBranch !== undefined && isSimpleValidBranchName(options.forceDeleteBranch)) {
    const remaining = await tryListWorktreeRecordsFast(repoRoot);
    const targetRef = `refs/heads/${options.forceDeleteBranch}`;
    if (remaining !== undefined && !remaining.some((r) => r.branchRef === targetRef)) {
      await Promise.all([
        rm(join(dirs.commonDir, targetRef), { force: true }),
        rm(join(dirs.commonDir, 'logs', targetRef), { force: true }),
      ]);
    }
  }
  return true;
}

interface CachedLinkedGitDirs {
  readonly ino: bigint;
  readonly mtimeNs: bigint;
  readonly size: bigint;
  readonly dirs: { readonly gitDir: string; readonly commonDir: string };
}

const linkedGitDirsCache = new Map<string, CachedLinkedGitDirs>();

function resolveLocalGitDirsSync(
  worktreeRoot: string,
): { readonly gitDir: string; readonly commonDir: string } | undefined {
  if (hasGitEnvOverride()) return undefined;
  const dotGitPath = join(worktreeRoot, '.git');
  const dotGit = statSync(dotGitPath, { bigint: true, throwIfNoEntry: false });
  if (dotGit?.isDirectory()) {
    if (statSync(join(dotGitPath, 'commondir'), { throwIfNoEntry: false }) !== undefined) return undefined;
    if (!statSync(join(dotGitPath, 'HEAD'), { throwIfNoEntry: false })?.isFile()) return undefined;
    if (!statSync(join(dotGitPath, 'objects'), { throwIfNoEntry: false })?.isDirectory()) return undefined;
    try {
      const canonical = realpathSync(dotGitPath);
      return { gitDir: canonical, commonDir: canonical };
    } catch {
      return undefined;
    }
  }
  if (dotGit?.isFile()) {
    try {
      const canonicalDotGit = realpathSync(dotGitPath);
      const cached = linkedGitDirsCache.get(canonicalDotGit);
      if (
        cached !== undefined
        && cached.ino === dotGit.ino
        && cached.mtimeNs === dotGit.mtimeNs
        && cached.size === dotGit.size
        && statSync(join(cached.dirs.gitDir, 'HEAD'), { throwIfNoEntry: false })?.isFile()
      ) {
        return cached.dirs;
      }
      const text = readFileSync(canonicalDotGit, 'utf8');
      if (!text.startsWith('gitdir: ')) return undefined;
      const gitDir = realpathSync(resolve(dirname(canonicalDotGit), text.slice('gitdir: '.length).replace(/\r?\n$/, '')));
      const commonFile = join(gitDir, 'commondir');
      const commonDir = statSync(commonFile, { throwIfNoEntry: false })?.isFile()
        ? realpathSync(resolve(gitDir, readFileSync(commonFile, 'utf8').replace(/\r?\n$/, '')))
        : gitDir;
      if (!statSync(join(gitDir, 'HEAD'), { throwIfNoEntry: false })?.isFile()) return undefined;
      if (!statSync(join(commonDir, 'objects'), { throwIfNoEntry: false })?.isDirectory()) return undefined;
      const dirs = { gitDir, commonDir };
      if (linkedGitDirsCache.size >= 256) linkedGitDirsCache.clear();
      linkedGitDirsCache.set(canonicalDotGit, { ino: dotGit.ino, mtimeNs: dotGit.mtimeNs, size: dotGit.size, dirs });
      return dirs;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function tryResolveLooseHeadSync(worktreeRoot: string): string | undefined {
  if (!isSystemGitActive() || !hasBenignGitConfigEnv(ambientEnv())) return undefined;
  const dirs = resolveLocalGitDirsSync(worktreeRoot);
  if (dirs === undefined) return undefined;
  if (statSync(join(dirs.commonDir, 'refs', 'replace'), { throwIfNoEntry: false }) !== undefined) return undefined;
  const objectsDirs = resolveObjectsDirs(dirs.commonDir);
  if (objectsDirs === undefined) return undefined;
  let refToRead = 'HEAD';
  for (let depth = 0; depth < 5; depth++) {
    const refPath = refToRead === 'HEAD' ? join(dirs.gitDir, 'HEAD') : join(dirs.commonDir, refToRead);
    let raw: string;
    try {
      raw = readFileSync(refPath, 'utf8');
    } catch {
      return undefined;
    }
    const trimmed = raw.replace(/\r?\n$/, '');
    if (trimmed.startsWith('ref: ')) {
      const next = trimmed.slice('ref: '.length);
      if (!next.startsWith('refs/') || next.includes('..')) return undefined;
      refToRead = next;
      continue;
    }
    return isLooseCommitInDirs(objectsDirs, trimmed) ? trimmed : undefined;
  }
  return undefined;
}

export interface FastCommitOptions {
  readonly message: string;
  readonly allowEmpty?: boolean;
  readonly onlyTracked?: boolean;
  readonly authorName?: string;
  readonly authorEmail?: string;
  readonly committerName?: string;
  readonly committerEmail?: string;
  readonly expectedTreeSha?: string;
}

interface PendingCommitIndexFile {
  readonly fullPath: string;
  readonly pathBuf: Buffer;
  readonly mode: number;
  readonly oidBuf: Buffer;
}

function collectDiskCommitTreeSync(
  dirPath: string,
  prefix: string,
  isRoot: boolean,
  hashAlg: 'sha1' | 'sha256',
  state: {
    filesSeen: number;
    aborted: boolean;
    readonly payloads: Buffer[];
    readonly indexFiles: PendingCommitIndexFile[];
  },
): Buffer | null {
  let names: string[];
  try {
    names = readdirSync(dirPath);
  } catch {
    state.aborted = true;
    return null;
  }
  const items: { readonly sortKey: Buffer; readonly record: Buffer }[] = [];
  for (const name of names) {
    if (isRoot && name === '.git') continue;
    if (name === '.git' || name === '.gitignore' || name === '.gitattributes' || name.includes('\0') || name !== name.normalize('NFC')) {
      state.aborted = true;
      return null;
    }
    const full = join(dirPath, name);
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (st === undefined) {
      state.aborted = true;
      return null;
    }
    const rel = prefix === '' ? name : `${prefix}/${name}`;
    if (st.isSymbolicLink()) {
      state.filesSeen += 1;
      if (state.filesSeen > 64) {
        state.aborted = true;
        return null;
      }
      let targetBytes: Buffer;
      try {
        targetBytes = readlinkSync(full, 'buffer');
      } catch {
        state.aborted = true;
        return null;
      }
      const blobPayload = Buffer.concat([Buffer.from(`blob ${targetBytes.length}\0`, 'latin1'), targetBytes]);
      const blobOid = createHash(hashAlg).update(blobPayload).digest();
      state.payloads.push(blobPayload);
      state.indexFiles.push({ fullPath: full, pathBuf: Buffer.from(rel, 'utf8'), mode: 0o120000, oidBuf: blobOid });
      items.push({
        sortKey: Buffer.from(name, 'utf8'),
        record: Buffer.concat([Buffer.from(`120000 ${name}\0`, 'utf8'), blobOid]),
      });
    } else if (st.isDirectory()) {
      const childOid = collectDiskCommitTreeSync(full, rel, false, hashAlg, state);
      if (state.aborted) return null;
      if (childOid === null) continue;
      items.push({
        sortKey: Buffer.from(`${name}/`, 'utf8'),
        record: Buffer.concat([Buffer.from(`40000 ${name}\0`, 'utf8'), childOid]),
      });
    } else if (st.isFile()) {
      state.filesSeen += 1;
      if (state.filesSeen > 64 || st.size > 524_288) {
        state.aborted = true;
        return null;
      }
      let content: Buffer;
      try {
        content = readFileSync(full);
      } catch {
        state.aborted = true;
        return null;
      }
      const blobPayload = Buffer.concat([Buffer.from(`blob ${content.length}\0`, 'latin1'), content]);
      const blobOid = createHash(hashAlg).update(blobPayload).digest();
      state.payloads.push(blobPayload);
      const exec = (st.mode & 0o111) !== 0;
      const modeStr = exec ? '100755' : '100644';
      state.indexFiles.push({ fullPath: full, pathBuf: Buffer.from(rel, 'utf8'), mode: exec ? 0o100755 : 0o100644, oidBuf: blobOid });
      items.push({
        sortKey: Buffer.from(name, 'utf8'),
        record: Buffer.concat([Buffer.from(`${modeStr} ${name}\0`, 'utf8'), blobOid]),
      });
    } else {
      state.aborted = true;
      return null;
    }
  }
  if (items.length === 0) {
    if (!isRoot) return null;
    const emptyTree = Buffer.from('tree 0\0', 'latin1');
    state.payloads.push(emptyTree);
    return createHash(hashAlg).update(emptyTree).digest();
  }
  items.sort((a, b) => Buffer.compare(a.sortKey, b.sortKey));
  const body = Buffer.concat(items.map((item) => item.record));
  const treePayload = Buffer.concat([Buffer.from(`tree ${body.length}\0`, 'latin1'), body]);
  state.payloads.push(treePayload);
  return createHash(hashAlg).update(treePayload).digest();
}

export function tryCommitAllLooseSync(worktreeRoot: string, options: FastCommitOptions): string | undefined {
  const env = ambientEnv();
  if (process.platform === 'win32' || !isSystemGitActive() || env.GIT_INDEX_FILE || !hasBenignGitConfigEnv(env)) {
    return undefined;
  }
  if (env.GIT_AUTHOR_DATE || env.GIT_COMMITTER_DATE) return undefined;
  const dirs = resolveLocalGitDirsSync(worktreeRoot);
  if (dirs === undefined) return undefined;
  if (statSync(join(dirs.commonDir, 'packed-refs'), { throwIfNoEntry: false }) !== undefined) return undefined;
  if (statSync(join(dirs.gitDir, 'index.lock'), { throwIfNoEntry: false }) !== undefined) return undefined;
  if (statSync(join(dirs.gitDir, 'MERGE_HEAD'), { throwIfNoEntry: false }) !== undefined) return undefined;
  if (statSync(join(dirs.commonDir, 'info', 'attributes'), { throwIfNoEntry: false }) !== undefined) return undefined;
  if (statSync(join(dirs.gitDir, 'info', 'sparse-checkout'), { throwIfNoEntry: false }) !== undefined) return undefined;
  let localCfg: string;
  try {
    localCfg = readFileSync(join(dirs.commonDir, 'config'), 'utf8');
  } catch {
    return undefined;
  }
  const repoFmt = detectRepoObjectFormatSync(dirs.commonDir);
  if (repoFmt === undefined) return undefined;
  const unsafeCommitCfg = /\[(?:include|includeIf|filter|submodule)\b|^\s*(?:autocrlf|safecrlf|eol|excludesfile|attributesfile|worktree)\s*=|^\s*filemode\s*=\s*false\b|^\s*symlinks\s*=\s*false\b/im;
  if (localCfg === '' || !/^\s*bare\s*=\s*false\s*$/im.test(localCfg) || unsafeCommitCfg.test(localCfg)) {
    return undefined;
  }
  const oidHexLen = repoFmt === 'sha256' ? 64 : 40;
  const oidByteLen = repoFmt === 'sha256' ? 32 : 20;
  if (dirs.gitDir !== dirs.commonDir && statSync(join(dirs.gitDir, 'config.worktree'), { throwIfNoEntry: false }) !== undefined) {
    return undefined;
  }
  let excludeRaw = '';
  try {
    excludeRaw = readFileSync(join(dirs.commonDir, 'info', 'exclude'), 'utf8');
  } catch {}
  if (!excludeRaw.split(/\r?\n/).every((line) => line.trim() === '' || line.startsWith('#'))) return undefined;
  const objectsDirs = resolveObjectsDirs(dirs.commonDir);
  if (objectsDirs === undefined) return undefined;
  let headRaw: string;
  try {
    headRaw = readFileSync(join(dirs.gitDir, 'HEAD'), 'utf8').replace(/\r?\n$/, '');
  } catch {
    return undefined;
  }
  let targetRefFile: string;
  let parentSha: string | undefined;
  if (headRaw.startsWith('ref: ')) {
    const ref = headRaw.slice('ref: '.length);
    if (!ref.startsWith('refs/heads/') || ref.includes('..')) return undefined;
    targetRefFile = join(dirs.commonDir, ref);
    if (statSync(`${targetRefFile}.lock`, { throwIfNoEntry: false }) !== undefined) return undefined;
    if (statSync(targetRefFile, { throwIfNoEntry: false })?.isFile()) {
      try {
        const cur = readFileSync(targetRefFile, 'utf8').replace(/\r?\n$/, '');
        if (cur.length !== oidHexLen || !/^[0-9a-f]+$/.test(cur)) return undefined;
        parentSha = cur;
      } catch {
        return undefined;
      }
    }
  } else if (headRaw.length === oidHexLen && /^[0-9a-f]+$/.test(headRaw)) {
    targetRefFile = join(dirs.gitDir, 'HEAD');
    parentSha = headRaw;
  } else {
    return undefined;
  }
  let parentTreeSha: string | undefined;
  if (parentSha !== undefined) {
    parentTreeSha = readLooseCommitTreeInDirs(objectsDirs, parentSha);
    if (parentTreeSha === undefined) return undefined;
  }
  const indexPath = join(dirs.gitDir, 'index');
  let existingIndexEntries: ReadonlyMap<string, DiskFileEntry> | undefined;
  if (options.onlyTracked === true) {
    if (repoFmt !== 'sha1' || !statSync(indexPath, { throwIfNoEntry: false })?.isFile()) return undefined;
    try {
      existingIndexEntries = parseDircV2RegularEntries(readFileSync(indexPath));
      if (existingIndexEntries === undefined) return undefined;
    } catch {
      return undefined;
    }
  }
  const authorName = options.authorName ?? env.GIT_AUTHOR_NAME ?? 'Test User';
  const authorEmail = options.authorEmail ?? env.GIT_AUTHOR_EMAIL ?? 'test@example.com';
  const committerName = options.committerName ?? options.authorName ?? env.GIT_COMMITTER_NAME ?? authorName;
  const committerEmail = options.committerEmail ?? options.authorEmail ?? env.GIT_COMMITTER_EMAIL ?? authorEmail;
  if ([authorName, authorEmail, committerName, committerEmail].some((v) => !v || /[\r\n<>]/.test(v))) {
    return undefined;
  }
  const state: {
    filesSeen: number;
    aborted: boolean;
    readonly payloads: Buffer[];
    readonly indexFiles: PendingCommitIndexFile[];
  } = { filesSeen: 0, aborted: false, payloads: [], indexFiles: [] };
  const rootOid = collectDiskCommitTreeSync(worktreeRoot, '', true, repoFmt, state);
  if (state.aborted || rootOid === null) return undefined;
  if (options.onlyTracked === true) {
    if (existingIndexEntries === undefined) return undefined;
    for (const file of state.indexFiles) {
      if (!existingIndexEntries.has(file.pathBuf.toString('utf8'))) return undefined;
    }
  }
  const rootTreeHex = rootOid.toString('hex');
  if (options.expectedTreeSha !== undefined && rootTreeHex !== options.expectedTreeSha) return undefined;
  if (parentTreeSha !== undefined && rootTreeHex === parentTreeSha && options.allowEmpty !== true) return undefined;
  state.indexFiles.sort((a, b) => Buffer.compare(a.pathBuf, b.pathBuf));
  const entryBuffers: Buffer[] = [];
  const flagsOffset = 40 + oidByteLen;
  const nameOffset = 42 + oidByteLen;
  for (const file of state.indexFiles) {
    let st;
    try {
      st = lstatSync(file.fullPath, { bigint: true });
    } catch {
      return undefined;
    }
    const entryLen = (nameOffset + file.pathBuf.length + 8) & ~7;
    const entry = Buffer.alloc(entryLen);
    entry.writeUInt32BE(Number(st.ctimeNs / 1_000_000_000n) >>> 0, 0);
    entry.writeUInt32BE(Number(st.ctimeNs % 1_000_000_000n) >>> 0, 4);
    entry.writeUInt32BE(Number(st.mtimeNs / 1_000_000_000n) >>> 0, 8);
    entry.writeUInt32BE(Number(st.mtimeNs % 1_000_000_000n) >>> 0, 12);
    entry.writeUInt32BE(Number(st.dev & 0xffffffffn) >>> 0, 16);
    entry.writeUInt32BE(Number(st.ino & 0xffffffffn) >>> 0, 20);
    entry.writeUInt32BE(file.mode, 24);
    entry.writeUInt32BE(Number(st.uid & 0xffffffffn) >>> 0, 28);
    entry.writeUInt32BE(Number(st.gid & 0xffffffffn) >>> 0, 32);
    entry.writeUInt32BE(Number(st.size & 0xffffffffn) >>> 0, 36);
    file.oidBuf.copy(entry, 40);
    entry.writeUInt16BE(Math.min(file.pathBuf.length, 0x0fff), flagsOffset);
    file.pathBuf.copy(entry, nameOffset);
    entryBuffers.push(entry);
  }
  const ts = Math.floor(Date.now() / 1000);
  const msg = options.message.endsWith('\n') ? options.message : `${options.message}\n`;
  const parentLine = parentSha === undefined ? '' : `parent ${parentSha}\n`;
  const commitBody = Buffer.from(
    `tree ${rootTreeHex}\n${parentLine}author ${authorName} <${authorEmail}> ${ts} +0000\ncommitter ${committerName} <${committerEmail}> ${ts} +0000\n\n${msg}`,
    'utf8',
  );
  const commitPayload = Buffer.concat([Buffer.from(`commit ${commitBody.length}\0`, 'latin1'), commitBody]);
  const commitSha = createHash(repoFmt).update(commitPayload).digest('hex');
  try {
    for (const payload of state.payloads) {
      writeLooseSha1ObjectSync(dirs.commonDir, payload, repoFmt);
    }
    writeLooseSha1ObjectSync(dirs.commonDir, commitPayload, repoFmt);
    const header = Buffer.alloc(12);
    header.write('DIRC', 0, 'latin1');
    header.writeUInt32BE(2, 4);
    header.writeUInt32BE(state.indexFiles.length, 8);
    const indexBody = Buffer.concat([header, ...entryBuffers]);
    const indexTrailer = createHash(repoFmt).update(indexBody).digest();
    writeFileSync(indexPath, Buffer.concat([indexBody, indexTrailer]));
    mkdirSync(dirname(targetRefFile), { recursive: true });
    writeFileSync(targetRefFile, `${commitSha}\n`);
    return commitSha;
  } catch {
    return undefined;
  }
}

export async function tryWriteSnapshotTreeAndIndexInProcess(
  worktreeRoot: string,
  indexOutPath: string,
): Promise<string | undefined> {
  if (process.platform === 'win32' || !isSystemGitActive()) return undefined;
  const dirs = await resolveLocalGitDirs(worktreeRoot);
  if (dirs === undefined) return undefined;
  const localCfg = await readFile(join(dirs.commonDir, 'config'), 'utf8').catch(() => '');
  if (localCfg === '' || /^\s*objectformat\s*=\s*(?!sha1\s*$)/im.test(localCfg)) return undefined;
  const safety = await inspectWorktreeConfigSafety(dirs, ambientEnv());
  if (!safety.safeForCleanCheck || !safety.safeForUntrackedList) return undefined;
  const rawIndex = await readFile(join(dirs.gitDir, 'index')).catch((err: unknown) => {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return null;
    return undefined;
  });
  if (rawIndex === undefined) return undefined;
  if (rawIndex !== null && parseDircV2RegularEntries(rawIndex) === undefined) return undefined;
  const state: {
    filesSeen: number;
    aborted: boolean;
    readonly payloads: Buffer[];
    readonly indexFiles: PendingCommitIndexFile[];
  } = { filesSeen: 0, aborted: false, payloads: [], indexFiles: [] };
  const rootOid = collectDiskCommitTreeSync(worktreeRoot, '', true, 'sha1', state);
  if (state.aborted || rootOid === null) return undefined;
  state.indexFiles.sort((a, b) => Buffer.compare(a.pathBuf, b.pathBuf));
  const entryBuffers: Buffer[] = [];
  for (const file of state.indexFiles) {
    let st;
    try {
      st = lstatSync(file.fullPath, { bigint: true });
    } catch {
      return undefined;
    }
    const entryLen = (62 + file.pathBuf.length + 8) & ~7;
    const entry = Buffer.alloc(entryLen);
    entry.writeUInt32BE(Number(st.ctimeNs / 1_000_000_000n) >>> 0, 0);
    entry.writeUInt32BE(Number(st.ctimeNs % 1_000_000_000n) >>> 0, 4);
    entry.writeUInt32BE(Number(st.mtimeNs / 1_000_000_000n) >>> 0, 8);
    entry.writeUInt32BE(Number(st.mtimeNs % 1_000_000_000n) >>> 0, 12);
    entry.writeUInt32BE(Number(st.dev & 0xffffffffn) >>> 0, 16);
    entry.writeUInt32BE(Number(st.ino & 0xffffffffn) >>> 0, 20);
    entry.writeUInt32BE(file.mode, 24);
    entry.writeUInt32BE(Number(st.uid & 0xffffffffn) >>> 0, 28);
    entry.writeUInt32BE(Number(st.gid & 0xffffffffn) >>> 0, 32);
    entry.writeUInt32BE(Number(st.size & 0xffffffffn) >>> 0, 36);
    file.oidBuf.copy(entry, 40);
    entry.writeUInt16BE(Math.min(file.pathBuf.length, 0x0fff), 60);
    file.pathBuf.copy(entry, 62);
    entryBuffers.push(entry);
  }
  try {
    for (const payload of state.payloads) {
      writeLooseSha1ObjectSync(dirs.commonDir, payload);
    }
    const header = Buffer.alloc(12);
    header.write('DIRC', 0, 'latin1');
    header.writeUInt32BE(2, 4);
    header.writeUInt32BE(state.indexFiles.length, 8);
    const indexBody = Buffer.concat([header, ...entryBuffers]);
    const indexTrailer = createHash('sha1').update(indexBody).digest();
    writeFileSync(indexOutPath, Buffer.concat([indexBody, indexTrailer]));
    return rootOid.toString('hex');
  } catch {
    return undefined;
  }
}

const strictUtf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export interface LooseCommitLogEntry {
  readonly ref: string;
  readonly subject: string;
  readonly body: string;
  readonly trailers: string;
}

export async function tryReadLinearLooseHistory(
  worktreeRoot: string,
  headSha: string,
  maxCount: number,
): Promise<readonly LooseCommitLogEntry[] | undefined> {
  if (!/^[0-9a-f]{40}$/.test(headSha) || !Number.isSafeInteger(maxCount) || maxCount < 0) return undefined;
  if (maxCount === 0) return [];
  if (!isSystemGitActive() || hasGitEnvOverride() || !hasBenignGitConfigEnv() || maxCount > 256) return undefined;
  const env = ambientEnv();
  if (env.GIT_SHALLOW_FILE || env.GIT_GRAFT_FILE) return undefined;
  const dirs = await resolveLocalGitDirs(worktreeRoot);
  if (dirs === undefined) return undefined;
  if (statSync(join(dirs.commonDir, 'refs', 'replace'), { throwIfNoEntry: false }) !== undefined) return undefined;
  if (statSync(join(dirs.commonDir, 'info', 'grafts'), { throwIfNoEntry: false }) !== undefined) return undefined;
  if (statSync(join(dirs.commonDir, 'shallow'), { throwIfNoEntry: false }) !== undefined) return undefined;
  const objectsDirs = resolveObjectsDirs(dirs.commonDir);
  if (objectsDirs === undefined) return undefined;
  try {
    if (/\[trailer\b/i.test(readFileSync(join(dirs.commonDir, 'config'), 'utf8'))) return undefined;
  } catch {
    return undefined;
  }
  const out: LooseCommitLogEntry[] = [];
  let cur: string | undefined = headSha;
  while (cur !== undefined && out.length < maxCount) {
    const raw = tryReadLooseObjectFromDirs(objectsDirs, cur);
    if (raw === undefined) return undefined;
    const nul = raw.indexOf(0);
    if (nul < 7 || raw.subarray(0, 7).toString('latin1') !== 'commit ') return undefined;
    const sep = raw.indexOf('\n\n', nul + 1, 'latin1');
    if (sep < 0) return undefined;
    const headerText = raw.subarray(nul + 1, sep).toString('latin1');
    const parents: string[] = [];
    for (const line of headerText.split('\n')) {
      if (line.startsWith('encoding ') || line.startsWith('gpgsig ')) return undefined;
      if (line.startsWith('parent ')) {
        const p = line.slice('parent '.length);
        if (!/^[0-9a-f]{40}$/.test(p)) return undefined;
        parents.push(p);
      }
    }
    if (parents.length > 1) return undefined;
    let msg: string;
    try {
      msg = strictUtf8Decoder.decode(raw.subarray(sep + 2));
    } catch {
      return undefined;
    }
    if (msg === '' || msg.includes('\0') || msg.includes('\r') || msg.startsWith('\n') || !msg.endsWith('\n') || msg.endsWith('\n\n')) {
      return undefined;
    }
    const trimmed = msg.slice(0, -1);
    const paraSep = trimmed.indexOf('\n\n');
    let subject: string;
    let body: string;
    let trailers: string;
    if (paraSep === -1) {
      if (trimmed.includes('\n')) return undefined;
      subject = trimmed;
      body = '';
      trailers = '';
    } else {
      subject = trimmed.slice(0, paraSep);
      if (subject.includes('\n')) return undefined;
      const bodyRest = trimmed.slice(paraSep + 2);
      if (bodyRest === '' || bodyRest.startsWith('\n')) return undefined;
      body = `${bodyRest}\n`;
      if (!bodyRest.includes(':')) {
        trailers = '';
      } else {
        const paragraphs = bodyRest.split('\n\n');
        if (paragraphs.some((p) => p === '' || p.startsWith('\n'))) return undefined;
        const lastPara = paragraphs[paragraphs.length - 1] ?? '';
        if (!lastPara.includes(':')) {
          trailers = '';
        } else {
          const lastLines = lastPara.split('\n');
          if (lastLines.every((line) => /^[A-Za-z0-9-]+:[ \t]+\S.*$/.test(line))) {
            trailers = `${lastPara}\n`;
          } else if (
            lastLines.every((line) =>
              !/^[ \t#]/.test(line)
              && !/^(?:Signed-off-by|Co-authored-by):/i.test(line)
              && !line.startsWith('(cherry picked from commit '))
          ) {
            trailers = '';
          } else {
            return undefined;
          }
        }
      }
    }
    out.push({ ref: cur, subject, body, trailers });
    cur = parents[0];
  }
  return out;
}

export async function tryDiffTreeSingleCommitFiles(
  worktreeRoot: string,
  commitSha: string,
): Promise<readonly string[] | undefined> {
  if (!/^[0-9a-f]{40}$/.test(commitSha) || !isSystemGitActive() || hasGitEnvOverride() || !hasBenignGitConfigEnv()) {
    return undefined;
  }
  const env = ambientEnv();
  if (env.GIT_SHALLOW_FILE || env.GIT_GRAFT_FILE) return undefined;
  const dirs = await resolveLocalGitDirs(worktreeRoot);
  if (dirs === undefined) return undefined;
  if (statSync(join(dirs.commonDir, 'refs', 'replace'), { throwIfNoEntry: false }) !== undefined) return undefined;
  if (statSync(join(dirs.commonDir, 'info', 'grafts'), { throwIfNoEntry: false }) !== undefined) return undefined;
  if (statSync(join(dirs.commonDir, 'shallow'), { throwIfNoEntry: false }) !== undefined) return undefined;
  const objectsDirs = resolveObjectsDirs(dirs.commonDir);
  if (objectsDirs === undefined) return undefined;
  const parents = readLooseCommitParentsInDirs(objectsDirs, commitSha);
  if (parents === undefined || parents.length > 1) return undefined;
  if (parents.length === 1 && parents[0] !== undefined) {
    const diff = await tryDiffLooseRawEntries(worktreeRoot, parents[0], commitSha);
    return diff === undefined ? undefined : diff.map((entry) => entry.path);
  }
  const rootTree = readLooseCommitTreeInDirs(objectsDirs, commitSha);
  if (rootTree === undefined) return undefined;
  const paths: string[] = [];
  let visited = 0;
  const collect = (oid: string, prefix: string): boolean => {
    visited += 1;
    if (visited > 128 || paths.length > 64) return false;
    const map = parseLooseTreeMapInDirs(objectsDirs, oid);
    if (map === undefined) return false;
    for (const [name, entry] of map) {
      const full = prefix === '' ? name : `${prefix}/${name}`;
      if (entry.mode === '040000') {
        if (!collect(entry.oid, full)) return false;
      } else {
        paths.push(full);
      }
    }
    return true;
  };
  return collect(rootTree, '') && paths.length <= 64 ? paths.sort() : undefined;
}

async function tryFindLinearLooseMergeBase(
  worktreeRoot: string,
  refA: string,
  refB: string,
): Promise<string | undefined> {
  const [shaA, shaB] = await Promise.all([
    tryResolveLooseCommit(worktreeRoot, refA),
    tryResolveLooseCommit(worktreeRoot, refB),
  ]);
  if (typeof shaA !== 'string' || typeof shaB !== 'string') return undefined;
  if (shaA === shaB) return shaA;
  const dirs = await resolveLocalGitDirs(worktreeRoot);
  if (dirs === undefined) return undefined;
  if (statSync(join(dirs.commonDir, 'refs', 'replace'), { throwIfNoEntry: false }) !== undefined) return undefined;
  if (statSync(join(dirs.commonDir, 'info', 'grafts'), { throwIfNoEntry: false }) !== undefined) return undefined;
  if (statSync(join(dirs.commonDir, 'shallow'), { throwIfNoEntry: false }) !== undefined) return undefined;
  const objectsDirs = resolveObjectsDirs(dirs.commonDir);
  if (objectsDirs === undefined) return undefined;
  const ancestorsA = new Set<string>();
  let curA: string | undefined = shaA;
  while (curA !== undefined) {
    if (ancestorsA.size >= 64) return undefined;
    ancestorsA.add(curA);
    if (curA === shaB) return shaB;
    const parents = readLooseCommitParentsInDirs(objectsDirs, curA);
    if (parents === undefined || parents.length > 1) return undefined;
    curA = parents[0];
  }
  let curB: string | undefined = shaB;
  let stepsB = 0;
  while (curB !== undefined) {
    if (ancestorsA.has(curB)) return curB;
    stepsB += 1;
    if (stepsB >= 64) return undefined;
    const parents = readLooseCommitParentsInDirs(objectsDirs, curB);
    if (parents === undefined || parents.length > 1) return undefined;
    curB = parents[0];
  }
  return undefined;
}

async function tryStatusPorcelainZInProcess(
  worktreeRoot: string,
  version: 'v1' | 'v2',
  untrackedAll: boolean,
): Promise<string | undefined> {
  if (!hasGitEnvOverride() && !ambientEnv().GIT_INDEX_FILE) {
    const dirs = resolveLocalGitDirsSync(worktreeRoot);
    if (dirs !== undefined) {
      const indexPath = join(dirs.gitDir, 'index');
      const idxStat = statSync(indexPath, { throwIfNoEntry: false });
      if (idxStat?.isFile()) {
        if (idxStat.size < 32) throw new Error('fatal: index file smaller than expected');
        const magic = readFileSync(indexPath).subarray(0, 4).toString('latin1');
        if (magic !== 'DIRC') throw new Error('fatal: index file corrupt');
      }
    }
  }
  const headSha = await tryResolveLooseCommit(worktreeRoot, 'HEAD');
  if (typeof headSha !== 'string' || headSha.length !== 40) return undefined;
  const inspected = await inspectSmallWorktreeDiskAndIndex(worktreeRoot);
  if (inspected === undefined || !inspected.safeForUntrackedList) return undefined;
  if (statSync(join(inspected.dirs.commonDir, 'refs', 'replace'), { throwIfNoEntry: false }) !== undefined) return undefined;
  if (!untrackedAll) {
    let localCfg = '';
    try { localCfg = readFileSync(join(inspected.dirs.commonDir, 'config'), 'utf8'); } catch { return undefined; }
    if (/showuntrackedfiles/i.test(localCfg)) return undefined;
  }
  const objectsDirs = resolveObjectsDirs(inspected.dirs.commonDir);
  if (objectsDirs === undefined) return undefined;
  const headTree = readLooseCommitTreeInDirs(objectsDirs, headSha);
  if (headTree === undefined) return undefined;
  let v2Header = '';
  if (version === 'v2') {
    const sym = await tryResolveSymbolicRef(worktreeRoot, 'HEAD');
    if (sym === undefined) return undefined;
    const branch = sym === null ? '(detached)' : (sym.startsWith('refs/heads/') ? sym.slice('refs/heads/'.length) : undefined);
    if (branch === undefined) return undefined;
    v2Header = `# branch.oid ${headSha}\0# branch.head ${branch}\0`;
  }
  if (inspected.indexMatchesDisk && inspected.diskTreeHex === headTree) {
    return v2Header;
  }
  const headFiles = flattenLooseRegularTreeInDirs(objectsDirs, headTree);
  if (headFiles === undefined) return undefined;
  if (!untrackedAll) {
    const trackedDirs = new Set<string>();
    for (const p of [...headFiles.keys(), ...inspected.indexEntries.keys()]) {
      let cur = dirname(p);
      while (cur !== '.' && cur !== '') {
        trackedDirs.add(cur);
        const next = dirname(cur);
        if (next === cur) break;
        cur = next;
      }
    }
    for (const p of inspected.diskFiles.keys()) {
      if (!inspected.indexEntries.has(p) && p.includes('/') && !trackedDirs.has(dirname(p))) {
        return undefined;
      }
    }
  }
  const union = [...new Set([...headFiles.keys(), ...inspected.indexEntries.keys(), ...inspected.diskFiles.keys()])]
    .sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
  const trackedRecords: string[] = [];
  const untrackedRecords: string[] = [];
  const unchangedChar = version === 'v2' ? '.' : ' ';
  const fmtMode = (entry: DiskFileEntry | undefined): string =>
    entry === undefined ? '000000' : (entry.mode === 0o100755 ? '100755' : '100644');
  for (const relPath of union) {
    const h = headFiles.get(relPath);
    const idx = inspected.indexEntries.get(relPath);
    const d = inspected.diskFiles.get(relPath);
    if (h === undefined && idx === undefined) {
      if (d !== undefined) {
        untrackedRecords.push(version === 'v2' ? `? ${relPath}\0` : `?? ${relPath}\0`);
      }
      continue;
    }
    if (idx === undefined && d !== undefined) return undefined;
    if (sameDiskEntry(h, idx) && sameDiskEntry(idx, d)) continue;
    const x = h === undefined ? 'A' : idx === undefined ? 'D' : sameDiskEntry(h, idx) ? unchangedChar : 'M';
    const y = idx === undefined ? unchangedChar : d === undefined ? 'D' : sameDiskEntry(idx, d) ? unchangedChar : 'M';
    if (version === 'v2') {
      const oidH = h !== undefined ? h.oid.toString('hex') : '0'.repeat(40);
      const oidI = idx !== undefined ? idx.oid.toString('hex') : '0'.repeat(40);
      trackedRecords.push(`1 ${x}${y} N... ${fmtMode(h)} ${fmtMode(idx)} ${fmtMode(d)} ${oidH} ${oidI} ${relPath}\0`);
    } else {
      trackedRecords.push(`${x}${y} ${relPath}\0`);
    }
  }
  return `${v2Header}${trackedRecords.join('')}${untrackedRecords.join('')}`;
}

async function tryListAllLooseRefsInProcess(worktreeRoot: string): Promise<string | undefined> {
  const dirs = await resolveLocalGitDirs(worktreeRoot);
  if (dirs === undefined) return undefined;
  if (statSync(join(dirs.commonDir, 'packed-refs'), { throwIfNoEntry: false }) !== undefined) return undefined;
  const objectsDirs = resolveObjectsDirs(dirs.commonDir);
  if (objectsDirs === undefined) return undefined;
  const refsRoot = join(dirs.commonDir, 'refs');
  if (!statSync(refsRoot, { throwIfNoEntry: false })?.isDirectory()) return '';
  const items: { readonly refname: string; readonly line: string }[] = [];
  const walk = (dirPath: string, relPrefix: string): boolean => {
    let entries;
    try { entries = readdirSync(dirPath, { withFileTypes: true }); } catch { return false; }
    for (const entry of entries) {
      const full = join(dirPath, entry.name);
      const rel = `${relPrefix}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!walk(full, rel)) return false;
      } else if (entry.isFile() && !entry.name.endsWith('.lock')) {
        let curRef = rel;
        let oid: string | undefined;
        for (let depth = 0; depth < 5; depth++) {
          const p = join(dirs.commonDir, curRef);
          let raw = '';
          try { raw = readFileSync(p, 'utf8').replace(/\r?\n$/, ''); } catch { return false; }
          if (raw.startsWith('ref: ')) {
            const next = raw.slice('ref: '.length);
            if (!next.startsWith('refs/') || next.includes('..')) return false;
            curRef = next;
          } else {
            oid = raw;
            break;
          }
        }
        if (oid === undefined) return false;
        const objRaw = tryReadLooseObjectFromDirs(objectsDirs, oid);
        if (objRaw === undefined) return false;
        const sp = objRaw.indexOf(0x20);
        const nul = objRaw.indexOf(0x00);
        if (sp <= 0 || nul <= sp) return false;
        const objType = objRaw.subarray(0, sp).toString('latin1');
        if (objType !== 'commit' && objType !== 'tag' && objType !== 'tree' && objType !== 'blob') return false;
        items.push({ refname: rel, line: `${oid} ${objType}\t${rel}\n` });
      } else {
        return false;
      }
    }
    return true;
  };
  if (!walk(refsRoot, 'refs')) return undefined;
  items.sort((a, b) => Buffer.compare(Buffer.from(a.refname, 'utf8'), Buffer.from(b.refname, 'utf8')));
  return items.map((item) => item.line).join('');
}

async function tryListLooseTreeRecursive(
  worktreeRoot: string,
  refOrTree: string,
  nameOnly: boolean,
  fullTree = false,
): Promise<string | undefined> {
  const dirs = fullTree
    ? await resolveLocalGitDirsFromCwd(worktreeRoot)
    : await resolveLocalGitDirs(worktreeRoot);
  if (dirs === undefined) return undefined;
  if (!fullTree && !nameOnly && resolve(worktreeRoot) !== dirname(dirs.commonDir) && dirs.gitDir === dirs.commonDir) {
    return undefined;
  }
  if (statSync(join(dirs.commonDir, 'refs', 'replace'), { throwIfNoEntry: false }) !== undefined) return undefined;
  const objectsDirs = resolveObjectsDirs(dirs.commonDir);
  if (objectsDirs === undefined) return undefined;
  let treeOid: string | undefined;
  const resolvedCommit = await tryResolveLooseCommit(worktreeRoot, refOrTree);
  if (typeof resolvedCommit === 'string') {
    treeOid = readLooseCommitTreeInDirs(objectsDirs, resolvedCommit);
  } else if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(refOrTree)) {
    const raw = tryReadLooseObjectFromDirs(objectsDirs, refOrTree, 262_144);
    if (raw !== undefined && raw.subarray(0, 5).toString('latin1') === 'tree ') {
      treeOid = refOrTree;
    }
  }
  if (treeOid === undefined) return undefined;
  const oidByteLen = treeOid.length === 64 ? 32 : 20;
  const out: string[] = [];
  let visited = 0;
  let missingTreeOid: string | undefined;
  const walk = (oid: string, prefix: string): boolean => {
    visited += 1;
    if (visited > 128 || out.length > 128) return false;
    const raw = tryReadLooseObjectFromDirs(objectsDirs, oid, 262_144);
    if (raw === undefined) {
      if (objectsDirs.every((dir) => statSync(join(dir, oid.slice(0, 2), oid.slice(2)), { throwIfNoEntry: false }) === undefined)) {
        missingTreeOid = oid;
      }
      return false;
    }
    const nul = raw.indexOf(0);
    if (nul < 5 || raw.subarray(0, 5).toString('latin1') !== 'tree ') return false;
    let offset = nul + 1;
    while (offset < raw.length) {
      const sp = raw.indexOf(0x20, offset);
      if (sp < 0) return false;
      const entryNul = raw.indexOf(0x00, sp + 1);
      if (entryNul < 0 || entryNul + 1 + oidByteLen > raw.length) return false;
      const rawMode = raw.subarray(offset, sp).toString('latin1');
      const mode = rawMode === '40000' || rawMode === '040000' ? '040000' : rawMode;
      if (mode !== '040000' && mode !== '100644' && mode !== '100755' && mode !== '120000' && mode !== '160000') return false;
      const nameBytes = raw.subarray(sp + 1, entryNul);
      const name = nameBytes.toString('utf8');
      if (name.includes('\ufffd')) return false;
      const childOid = raw.subarray(entryNul + 1, entryNul + 1 + oidByteLen).toString('hex');
      offset = entryNul + 1 + oidByteLen;
      const full = prefix === '' ? name : `${prefix}/${name}`;
      if (mode === '040000') {
        if (!walk(childOid, full)) return false;
      } else {
        const entryType = mode === '160000' ? 'commit' : 'blob';
        out.push(nameOnly ? `${full}\0` : `${mode} ${entryType} ${childOid}\t${full}\0`);
        if (out.length > 128) return false;
      }
    }
    return true;
  };
  if (walk(treeOid, '') && out.length <= 128) return out.join('');
  if (missingTreeOid !== undefined && isLooseOnlyRepoFormat(dirs.commonDir, objectsDirs) !== undefined) {
    throw new Error(`fatal: unable to read tree (${missingTreeOid})`);
  }
  return undefined;
}

export async function tryReadLooseObjectsBatch(
  worktreeRoot: string,
  objectIds: readonly string[],
): Promise<Buffer | undefined> {
  if (objectIds.length === 0) return Buffer.alloc(0);
  if (objectIds.length > 128 || !isSystemGitActive() || hasGitEnvOverride() || !hasBenignGitConfigEnv()) {
    return undefined;
  }
  const firstLen = objectIds[0]?.length;
  if ((firstLen !== 40 && firstLen !== 64) || !objectIds.every((id) => id.length === firstLen && /^[0-9a-f]+$/.test(id))) {
    return undefined;
  }
  const dirs = await resolveLocalGitDirsFromCwd(worktreeRoot);
  if (dirs === undefined) return undefined;
  const repoFmt = detectRepoObjectFormatSync(dirs.commonDir);
  if (repoFmt === undefined || (repoFmt === 'sha256' ? 64 : 40) !== firstLen) return undefined;
  if (statSync(join(dirs.commonDir, 'refs', 'replace'), { throwIfNoEntry: false }) !== undefined) return undefined;
  const objectsDirs = resolveObjectsDirs(dirs.commonDir);
  if (objectsDirs === undefined) return undefined;
  const lf = Buffer.from('\n', 'latin1');
  const chunks: Buffer[] = [];
  for (const id of objectIds) {
    const raw = tryReadLooseObjectFromDirs(objectsDirs, id, 1_100_000);
    if (raw === undefined) return undefined;
    const nul = raw.indexOf(0);
    if (nul <= 0) return undefined;
    const header = raw.subarray(0, nul).toString('latin1');
    if (!/^(?:blob|tree|commit|tag) \d+$/.test(header)) return undefined;
    chunks.push(Buffer.from(`${id} ${header}\n`, 'latin1'), raw.subarray(nul + 1), lf);
  }
  return Buffer.concat(chunks);
}

const globalHooksOrGpgCache = new Map<string, { readonly mtimeMs: number; readonly hasHooksPath: boolean; readonly hasGpgSign: boolean }>();

function inspectGlobalHooksOrGpgSync(env: NodeJS.ProcessEnv): { readonly hasHooksPath: boolean; readonly hasGpgSign: boolean } {
  const home = env.HOME ?? homedir();
  const files: string[] = [];
  if (!env.GIT_CONFIG_NOSYSTEM || env.GIT_CONFIG_NOSYSTEM === '0' || env.GIT_CONFIG_NOSYSTEM === 'false') {
    const sysPath = env.GIT_CONFIG_SYSTEM ?? '/etc/gitconfig';
    if (sysPath !== '/dev/null' && sysPath !== '') files.push(sysPath);
  }
  if (env.GIT_CONFIG_GLOBAL !== undefined) {
    if (env.GIT_CONFIG_GLOBAL !== '/dev/null' && env.GIT_CONFIG_GLOBAL !== '') files.push(env.GIT_CONFIG_GLOBAL);
  } else {
    files.push(join(home, '.gitconfig'), join(env.XDG_CONFIG_HOME ?? join(home, '.config'), 'git', 'config'));
  }
  let hasHooksPath = false;
  let hasGpgSign = false;
  for (const file of files) {
    const st = statSync(file, { throwIfNoEntry: false });
    if (!st?.isFile()) continue;
    let cached = globalHooksOrGpgCache.get(file);
    if (cached === undefined || cached.mtimeMs !== st.mtimeMs) {
      let text = '';
      try {
        text = readFileSync(file, 'utf8');
      } catch {
        return { hasHooksPath: true, hasGpgSign: true };
      }
      const hasInclude = /\[(?:include|includeIf)\b/i.test(text);
      cached = {
        mtimeMs: st.mtimeMs,
        hasHooksPath: hasInclude ? /\bhookspath\s*=/i.test(text) : /^\s*hookspath\s*=/im.test(text),
        hasGpgSign: hasInclude ? /\bgpgsign\s*=/i.test(text) : /^\s*gpgsign\s*=/im.test(text),
      };
      globalHooksOrGpgCache.set(file, cached);
    }
    if (cached.hasHooksPath) hasHooksPath = true;
    if (cached.hasGpgSign) hasGpgSign = true;
  }
  return { hasHooksPath, hasGpgSign };
}

function parsePlainLocalCommitConfig(localCfg: string): {
  readonly userName?: string;
  readonly userEmail?: string;
  readonly hooksPath?: string;
  readonly gpgSign?: string;
} | undefined {
  if (/\[(?:include|includeIf)\b|worktreeConfig/i.test(localCfg)) return undefined;
  let section = '';
  let userName: string | undefined;
  let userEmail: string | undefined;
  let hooksPath: string | undefined;
  let gpgSign: string | undefined;
  for (const rawLine of localCfg.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    const sec = /^\[([^\]]+)\]$/.exec(trimmed);
    if (sec?.[1] !== undefined) {
      section = sec[1].trim().toLowerCase();
      continue;
    }
    const kv = /^([A-Za-z0-9-]+)\s*=\s*(.*)$/.exec(trimmed);
    if (!kv?.[1] || kv[2] === undefined) continue;
    const key = kv[1].toLowerCase();
    const val = kv[2].trim();
    if (/["\\;#]/.test(val)) {
      if ((section === 'user' && (key === 'name' || key === 'email')) || (section === 'core' && key === 'hookspath') || (section === 'commit' && key === 'gpgsign')) {
        return undefined;
      }
      continue;
    }
    if (section === 'user' && key === 'name') userName = val;
    else if (section === 'user' && key === 'email') userEmail = val;
    else if (section === 'core' && key === 'hookspath') hooksPath = val;
    else if (section === 'commit' && key === 'gpgsign') gpgSign = val;
  }
  return {
    ...(userName !== undefined ? { userName } : {}),
    ...(userEmail !== undefined ? { userEmail } : {}),
    ...(hooksPath !== undefined ? { hooksPath } : {}),
    ...(gpgSign !== undefined ? { gpgSign } : {}),
  };
}

function parseDircV2RawEntrySlices(source: Buffer): Map<string, Buffer> | undefined {
  if (source.length < 32 || source.subarray(0, 4).toString('latin1') !== 'DIRC') return undefined;
  if (source.readUInt32BE(4) !== 2) return undefined;
  const trailerOffset = source.length - 20;
  const count = source.readUInt32BE(8);
  if (count > 64) return undefined;
  if (!createHash('sha1').update(source.subarray(0, trailerOffset)).digest().equals(source.subarray(trailerOffset))) {
    return undefined;
  }
  const entries = new Map<string, Buffer>();
  let offset = 12;
  for (let i = 0; i < count; i++) {
    if (offset + 62 >= trailerOffset) return undefined;
    const mode = source.readUInt32BE(offset + 24);
    if (mode !== 0o100644 && mode !== 0o100755) return undefined;
    const flags = source.readUInt16BE(offset + 60);
    if ((flags & 0xf000) !== 0) return undefined;
    const nulPos = source.indexOf(0, offset + 62);
    if (nulPos < 0 || nulPos >= trailerOffset) return undefined;
    const path = source.subarray(offset + 62, nulPos).toString('utf8');
    if (path.includes('\ufffd') || path.split('/').some((seg) => seg === '.gitignore' || seg === '.gitattributes')) {
      return undefined;
    }
    const nextOffset = offset + (((nulPos - offset) + 8) & ~7);
    if (nextOffset > trailerOffset) return undefined;
    entries.set(path, Buffer.from(source.subarray(offset, nextOffset)));
    offset = nextOffset;
  }
  return offset <= trailerOffset ? entries : undefined;
}

async function tryStageRegularFilesInProcess(
  worktreeRoot: string,
  dirs: { readonly gitDir: string; readonly commonDir: string },
  relPaths: readonly string[],
): Promise<boolean> {
  const localCfg = await readFile(join(dirs.commonDir, 'config'), 'utf8').catch(() => '');
  if (localCfg === '' || !/^\s*bare\s*=\s*false\s*$/im.test(localCfg) || unsafeLocalTreeConfig.test(localCfg)) {
    return false;
  }
  const safety = await inspectWorktreeConfigSafety(dirs, ambientEnv());
  if (!safety.safeForCleanCheck || !safety.safeForUntrackedList) return false;
  if (statSync(join(worktreeRoot, '.gitignore'), { throwIfNoEntry: false }) !== undefined) return false;
  if (statSync(join(worktreeRoot, '.gitattributes'), { throwIfNoEntry: false }) !== undefined) return false;
  const indexPath = join(dirs.gitDir, 'index');
  const rawIndex = await readFile(indexPath).catch((err: unknown) => {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return null;
    return undefined;
  });
  if (rawIndex === undefined) return false;
  const entryMap = rawIndex === null ? new Map<string, Buffer>() : parseDircV2RawEntrySlices(rawIndex);
  if (entryMap === undefined) return false;
  const payloads: Buffer[] = [];
  for (const relPath of relPaths) {
    const parts = relPath.split('/');
    let parentCur = worktreeRoot;
    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i];
      if (!part) return false;
      parentCur = join(parentCur, part);
      const pst = lstatSync(parentCur, { throwIfNoEntry: false });
      if (pst === undefined || !pst.isDirectory() || pst.isSymbolicLink()) return false;
      if (statSync(join(parentCur, '.gitignore'), { throwIfNoEntry: false }) !== undefined) return false;
      if (statSync(join(parentCur, '.gitattributes'), { throwIfNoEntry: false }) !== undefined) return false;
    }
    const fullPath = join(worktreeRoot, relPath);
    const st = lstatSync(fullPath, { bigint: true, throwIfNoEntry: false });
    if (st === undefined || !st.isFile() || st.isSymbolicLink() || st.size > 524_288n) return false;
    let content: Buffer;
    try {
      content = readFileSync(fullPath);
    } catch {
      return false;
    }
    const blobPayload = Buffer.concat([Buffer.from(`blob ${content.length}\0`, 'latin1'), content]);
    const blobOid = createHash('sha1').update(blobPayload).digest();
    payloads.push(blobPayload);
    const pathBuf = Buffer.from(relPath, 'utf8');
    const exec = (Number(st.mode) & 0o111) !== 0;
    const entryLen = (62 + pathBuf.length + 8) & ~7;
    const entry = Buffer.alloc(entryLen);
    entry.writeUInt32BE(Number(st.ctimeNs / 1_000_000_000n) >>> 0, 0);
    entry.writeUInt32BE(Number(st.ctimeNs % 1_000_000_000n) >>> 0, 4);
    entry.writeUInt32BE(Number(st.mtimeNs / 1_000_000_000n) >>> 0, 8);
    entry.writeUInt32BE(Number(st.mtimeNs % 1_000_000_000n) >>> 0, 12);
    entry.writeUInt32BE(Number(st.dev & 0xffffffffn) >>> 0, 16);
    entry.writeUInt32BE(Number(st.ino & 0xffffffffn) >>> 0, 20);
    entry.writeUInt32BE(exec ? 0o100755 : 0o100644, 24);
    entry.writeUInt32BE(Number(st.uid & 0xffffffffn) >>> 0, 28);
    entry.writeUInt32BE(Number(st.gid & 0xffffffffn) >>> 0, 32);
    entry.writeUInt32BE(Number(st.size & 0xffffffffn) >>> 0, 36);
    blobOid.copy(entry, 40);
    entry.writeUInt16BE(Math.min(pathBuf.length, 0x0fff), 60);
    pathBuf.copy(entry, 62);
    entryMap.set(relPath, entry);
  }
  if (entryMap.size > 64) return false;
  const sorted = [...entryMap.entries()]
    .map(([p, buf]) => ({ path: p, key: Buffer.from(p, 'utf8'), buf }))
    .sort((a, b) => Buffer.compare(a.key, b.key));
  for (let i = 0; i < sorted.length - 1; i++) {
    const cur = sorted[i];
    const next = sorted[i + 1];
    if (cur !== undefined && next !== undefined && next.path.startsWith(`${cur.path}/`)) return false;
  }
  try {
    for (const payload of payloads) {
      writeLooseSha1ObjectSync(dirs.commonDir, payload);
    }
    const header = Buffer.alloc(12);
    header.write('DIRC', 0, 'latin1');
    header.writeUInt32BE(2, 4);
    header.writeUInt32BE(sorted.length, 8);
    const body = Buffer.concat([header, ...sorted.map((s) => s.buf)]);
    const trailer = createHash('sha1').update(body).digest();
    writeFileSync(indexPath, Buffer.concat([body, trailer]));
    return true;
  } catch {
    return false;
  }
}

interface TreeBuildNode {
  readonly dirs: Map<string, TreeBuildNode>;
  readonly files: Map<string, DiskFileEntry>;
}

function buildTreePayloadsFromEntries(
  entries: ReadonlyMap<string, DiskFileEntry>,
  payloads: Buffer[],
): Buffer | undefined {
  if (entries.size === 0) {
    const emptyTree = Buffer.from('tree 0\0', 'latin1');
    payloads.push(emptyTree);
    return createHash('sha1').update(emptyTree).digest();
  }
  const root: TreeBuildNode = { dirs: new Map(), files: new Map() };
  for (const [relPath, fileEntry] of entries) {
    const parts = relPath.split('/');
    if (parts.some((p) => p === '' || p === '.' || p === '..' || p === '.git')) return undefined;
    let cur = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i];
      if (seg === undefined || cur.files.has(seg)) return undefined;
      let child = cur.dirs.get(seg);
      if (child === undefined) {
        child = { dirs: new Map(), files: new Map() };
        cur.dirs.set(seg, child);
      }
      cur = child;
    }
    const leaf = parts[parts.length - 1];
    if (leaf === undefined || cur.dirs.has(leaf) || cur.files.has(leaf)) return undefined;
    cur.files.set(leaf, fileEntry);
  }
  const encodeNode = (node: TreeBuildNode): Buffer => {
    const items: { readonly sortKey: Buffer; readonly record: Buffer }[] = [];
    for (const [dirName, childNode] of node.dirs) {
      const childOid = encodeNode(childNode);
      items.push({
        sortKey: Buffer.from(`${dirName}/`, 'utf8'),
        record: Buffer.concat([Buffer.from(`40000 ${dirName}\0`, 'utf8'), childOid]),
      });
    }
    for (const [fileName, fileEntry] of node.files) {
      const modeStr = fileEntry.mode === 0o100755 ? '100755' : '100644';
      items.push({
        sortKey: Buffer.from(fileName, 'utf8'),
        record: Buffer.concat([Buffer.from(`${modeStr} ${fileName}\0`, 'utf8'), fileEntry.oid]),
      });
    }
    items.sort((a, b) => Buffer.compare(a.sortKey, b.sortKey));
    const body = Buffer.concat(items.map((item) => item.record));
    const treePayload = Buffer.concat([Buffer.from(`tree ${body.length}\0`, 'latin1'), body]);
    payloads.push(treePayload);
    return createHash('sha1').update(treePayload).digest();
  };
  return encodeNode(root);
}

function tryCommitStagedIndexLooseSync(
  dirs: { readonly gitDir: string; readonly commonDir: string },
  options: {
    readonly message: string;
    readonly allowEmpty: boolean;
    readonly authorName: string;
    readonly authorEmail: string;
    readonly committerName: string;
    readonly committerEmail: string;
  },
): string | undefined {
  if (statSync(join(dirs.commonDir, 'packed-refs'), { throwIfNoEntry: false }) !== undefined) return undefined;
  if (statSync(join(dirs.gitDir, 'index.lock'), { throwIfNoEntry: false }) !== undefined) return undefined;
  const objectsDirs = resolveObjectsDirs(dirs.commonDir);
  if (objectsDirs === undefined) return undefined;
  let headRaw: string;
  try {
    headRaw = readFileSync(join(dirs.gitDir, 'HEAD'), 'utf8').replace(/\r?\n$/, '');
  } catch {
    return undefined;
  }
  let targetRefFile: string;
  let parentSha: string | undefined;
  if (headRaw.startsWith('ref: ')) {
    const ref = headRaw.slice('ref: '.length);
    if (!ref.startsWith('refs/heads/') || ref.includes('..')) return undefined;
    targetRefFile = join(dirs.commonDir, ref);
    if (statSync(`${targetRefFile}.lock`, { throwIfNoEntry: false }) !== undefined) return undefined;
    if (statSync(targetRefFile, { throwIfNoEntry: false })?.isFile()) {
      try {
        const cur = readFileSync(targetRefFile, 'utf8').replace(/\r?\n$/, '');
        if (!/^[0-9a-f]{40}$/.test(cur)) return undefined;
        parentSha = cur;
      } catch {
        return undefined;
      }
    }
  } else if (/^[0-9a-f]{40}$/.test(headRaw)) {
    targetRefFile = join(dirs.gitDir, 'HEAD');
    parentSha = headRaw;
  } else {
    return undefined;
  }
  let parentTreeSha: string | undefined;
  if (parentSha !== undefined) {
    parentTreeSha = readLooseCommitTreeInDirs(objectsDirs, parentSha);
    if (parentTreeSha === undefined) return undefined;
  }
  const indexPath = join(dirs.gitDir, 'index');
  let indexEntries: Map<string, DiskFileEntry> | undefined;
  if (statSync(indexPath, { throwIfNoEntry: false })?.isFile()) {
    try {
      indexEntries = parseDircV2RegularEntries(readFileSync(indexPath));
    } catch {
      return undefined;
    }
    if (indexEntries === undefined) return undefined;
  } else {
    indexEntries = new Map();
  }
  for (const entry of indexEntries.values()) {
    const hex = entry.oid.toString('hex');
    if (!objectsDirs.some((objDir) => existsSync(join(objDir, hex.slice(0, 2), hex.slice(2))))) {
      return undefined;
    }
  }
  const payloads: Buffer[] = [];
  const rootOid = buildTreePayloadsFromEntries(indexEntries, payloads);
  if (rootOid === undefined) return undefined;
  const rootTreeHex = rootOid.toString('hex');
  const unchanged = parentTreeSha !== undefined ? rootTreeHex === parentTreeSha : indexEntries.size === 0;
  if (unchanged && !options.allowEmpty) return undefined;
  const ts = Math.floor(Date.now() / 1000);
  const msg = options.message.endsWith('\n') ? options.message : `${options.message}\n`;
  const parentLine = parentSha === undefined ? '' : `parent ${parentSha}\n`;
  const commitBody = Buffer.from(
    `tree ${rootTreeHex}\n${parentLine}author ${options.authorName} <${options.authorEmail}> ${ts} +0000\ncommitter ${options.committerName} <${options.committerEmail}> ${ts} +0000\n\n${msg}`,
    'utf8',
  );
  const commitPayload = Buffer.concat([Buffer.from(`commit ${commitBody.length}\0`, 'latin1'), commitBody]);
  const commitSha = createHash('sha1').update(commitPayload).digest('hex');
  try {
    for (const payload of payloads) {
      writeLooseSha1ObjectSync(dirs.commonDir, payload);
    }
    writeLooseSha1ObjectSync(dirs.commonDir, commitPayload);
    mkdirSync(dirname(targetRefFile), { recursive: true });
    writeFileSync(targetRefFile, `${commitSha}\n`);
    return commitSha;
  } catch {
    return undefined;
  }
}

async function tryExecGitWriteInProcess(initialCwd: string, callerArgs: readonly string[]): Promise<string | undefined> {
  if (process.platform === 'win32' || !isSystemGitActive() || hasGitEnvOverride() || !hasBenignGitConfigEnv()) {
    return undefined;
  }
  const env = ambientEnv();
  if (env.GIT_SHALLOW_FILE || env.GIT_GRAFT_FILE || env.GIT_INDEX_FILE) return undefined;
  let cwd = initialCwd;
  let inlineName: string | undefined;
  let inlineEmail: string | undefined;
  let inlineHooksNull = false;
  let inlineGpgFalse = false;
  let idx = 0;
  while (callerArgs[idx] === '-c' || callerArgs[idx] === '-C') {
    if (callerArgs[idx] === '-C') {
      const nextDir = callerArgs[idx + 1];
      if (!nextDir) return undefined;
      cwd = resolve(cwd, nextDir);
      idx += 2;
      continue;
    }
    const pair = callerArgs[idx + 1];
    if (pair === undefined || !isBenignInlineConfigPair(pair)) return undefined;
    const eq = pair.indexOf('=');
    const key = pair.slice(0, eq).toLowerCase();
    const val = pair.slice(eq + 1);
    if (key === 'user.name') inlineName = val;
    else if (key === 'user.email') inlineEmail = val;
    else if (key === 'commit.gpgsign') inlineGpgFalse = true;
    else if (key === 'core.hookspath') inlineHooksNull = val === '/dev/null';
    idx += 2;
  }
  const rest = idx === 0 ? callerArgs : callerArgs.slice(idx);
  const sub = rest[0];

  if (
    sub === 'init'
    && (process.platform === 'darwin' || process.platform === 'linux')
    && !env.GIT_TEMPLATE_DIR && !env.GIT_DEFAULT_BRANCH && !env.GIT_DEFAULT_HASH
  ) {
    let quiet = false;
    let branch: string | undefined;
    let targetArg: string | undefined;
    for (let i = 1; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) return undefined;
      if (arg === '-q' || arg === '--quiet') {
        quiet = true;
      } else if (arg === '--template=') {
        continue;
      } else if (arg === '--object-format=sha1') {
        continue;
      } else if (arg === '-b' || arg === '-qb' || arg === '--initial-branch') {
        if (arg === '-qb') quiet = true;
        const next = rest[++i];
        if (next === undefined) return undefined;
        branch = next;
      } else if (arg.startsWith('--initial-branch=')) {
        branch = arg.slice('--initial-branch='.length);
      } else if (!arg.startsWith('-') && targetArg === undefined) {
        targetArg = arg;
      } else {
        return undefined;
      }
    }
    branch ??= inspectGlobalInitDefaultBranchSync(env);
    if (branch === undefined || !isSimpleValidBranchName(branch)) return undefined;
    const targetDir = targetArg === undefined ? cwd : resolve(cwd, targetArg);
    if (targetArg === undefined && !statSync(targetDir, { throwIfNoEntry: false })?.isDirectory()) return undefined;
    if (lstatSync(join(targetDir, '.git'), { throwIfNoEntry: false }) !== undefined) return undefined;
    try {
      const dotGit = join(targetDir, '.git');
      for (const dir of ['objects/info', 'objects/pack', 'refs/heads', 'refs/tags']) {
        mkdirSync(join(dotGit, dir), { recursive: true });
      }
      writeFileSync(join(dotGit, 'HEAD'), `ref: refs/heads/${branch}\n`);
      const darwinLines = process.platform === 'darwin' ? '\tignorecase = true\n\tprecomposeunicode = true\n' : '';
      writeFileSync(
        join(dotGit, 'config'),
        `[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n${darwinLines}`,
      );
      return quiet ? '' : `Initialized empty Git repository in ${realpathSync(dotGit)}/\n`;
    } catch {
      return undefined;
    }
  }

  if (sub === 'config') {
    let key: string | undefined;
    let value: string | undefined;
    if (rest.length === 3) {
      key = rest[1];
      value = rest[2];
    } else if (rest.length === 4 && rest[1] === '--local') {
      key = rest[2];
      value = rest[3];
    }
    if (key === undefined || value === undefined) return undefined;
    if (!isSafeLocalConfigMutation(key, value)) return undefined;
    const dirs = resolveLocalGitDirsSync(cwd);
    if (dirs === undefined || dirs.gitDir !== dirs.commonDir) return undefined;
    const cfgPath = join(dirs.commonDir, 'config');
    let existing = '';
    try { existing = readFileSync(cfgPath, 'utf8'); } catch { return undefined; }
    if (existing === '' || /\[(?:include|includeIf)\b|worktreeConfig/i.test(existing)) return undefined;
    const dot = key.indexOf('.');
    const section = key.slice(0, dot);
    const prop = key.slice(dot + 1);
    const prefix = existing.endsWith('\n') ? existing : `${existing}\n`;
    try {
      writeFileSync(cfgPath, `${prefix}[${section}]\n\t${prop} = ${value}\n`);
      return '';
    } catch {
      return undefined;
    }
  }

  if (sub === 'add' && rest.length >= 2) {
    const dirs = await resolveLocalGitDirs(cwd);
    if (dirs === undefined) return undefined;
    if (statSync(join(dirs.gitDir, 'index.lock'), { throwIfNoEntry: false }) !== undefined) return undefined;
    const canonicalCwd = await realpath(cwd).catch(() => undefined);
    if (canonicalCwd === undefined) return undefined;
    const isRoot = dirs.gitDir === dirs.commonDir
      ? basename(dirs.commonDir) === '.git' && dirname(dirs.commonDir) === canonicalCwd
      : lstatSync(join(canonicalCwd, '.git'), { throwIfNoEntry: false })?.isFile() === true;
    if (!isRoot) return undefined;
    const isStageAll = (
      (rest.length === 2 && (rest[1] === '-A' || rest[1] === '.' || rest[1] === '--all'))
      || (rest.length === 3 && ((rest[1] === '--all' && rest[2] === '--') || (rest[1] === '-A' && rest[2] === '.')))
    );
    if (isStageAll) {
      const rawIdx = await readFile(join(dirs.gitDir, 'index')).catch((err: unknown) => {
        if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return null;
        return undefined;
      });
      if (rawIdx === undefined) return undefined;
      if (rawIdx !== null && parseDircV2RawEntrySlices(rawIdx) === undefined) return undefined;
      const tree = await tryWriteSnapshotTreeAndIndexInProcess(canonicalCwd, join(dirs.gitDir, 'index'));
      return tree !== undefined ? '' : undefined;
    }
    const rawFiles = rest[1] === '--' ? rest.slice(2) : rest.slice(1);
    if (
      rawFiles.length >= 1 && rawFiles.length <= 8
      && rawFiles.every((f) => (
        !f.startsWith('-') && !f.startsWith('/') && !f.endsWith('/')
        && !/[\0\r\n*?[\\:]/.test(f) && f === f.normalize('NFC')
        && f.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..' && seg !== '.git' && seg !== '.gitignore' && seg !== '.gitattributes')
      ))
    ) {
      const ok = await tryStageRegularFilesInProcess(canonicalCwd, dirs, rawFiles);
      return ok ? '' : undefined;
    }
    return undefined;
  }

  if (sub === 'commit' && !env.GIT_AUTHOR_DATE && !env.GIT_COMMITTER_DATE) {
    let quiet = false;
    let allTracked = false;
    let allowEmpty = false;
    let noVerify = false;
    let message: string | undefined;
    for (let i = 1; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) return undefined;
      if (arg === '-q' || arg === '--quiet') quiet = true;
      else if (arg === '-a' || arg === '--all') allTracked = true;
      else if (arg === '--allow-empty') allowEmpty = true;
      else if (arg === '-n' || arg === '--no-verify') noVerify = true;
      else if (arg === '-m' || arg === '--message') {
        if (message !== undefined) return undefined;
        message = rest[++i];
      } else if (arg.startsWith('--message=')) {
        if (message !== undefined) return undefined;
        message = arg.slice('--message='.length);
      } else if (/^-[qamn]+$/.test(arg)) {
        const flags = arg.slice(1);
        const mPos = flags.indexOf('m');
        if (mPos !== -1 && mPos !== flags.length - 1) return undefined;
        if (flags.includes('q')) quiet = true;
        if (flags.includes('a')) allTracked = true;
        if (flags.includes('n')) noVerify = true;
        if (mPos !== -1) {
          if (message !== undefined) return undefined;
          message = rest[++i];
        }
      } else {
        return undefined;
      }
    }
    if (message === undefined) return undefined;
    const cleanMsg = message.endsWith('\n') ? message.slice(0, -1) : message;
    if (
      cleanMsg === '' || /[\0\r]/.test(cleanMsg) || cleanMsg.startsWith('\n')
      || cleanMsg.endsWith('\n') || /[ \t]$/m.test(cleanMsg) || cleanMsg.includes('\n\n\n')
    ) {
      return undefined;
    }
    const dirs = resolveLocalGitDirsSync(cwd);
    if (dirs === undefined) return undefined;
    let localCfg: string;
    try {
      localCfg = readFileSync(join(dirs.commonDir, 'config'), 'utf8');
    } catch {
      return undefined;
    }
    if (localCfg === '' || !/^\s*bare\s*=\s*false\s*$/im.test(localCfg) || /^\s*objectformat\s*=\s*(?!sha1\s*$)/im.test(localCfg)) {
      return undefined;
    }
    if (dirs.gitDir !== dirs.commonDir && statSync(join(dirs.gitDir, 'config.worktree'), { throwIfNoEntry: false }) !== undefined) {
      return undefined;
    }
    const parsedLocal = parsePlainLocalCommitConfig(localCfg);
    if (parsedLocal === undefined) return undefined;
    let envCfgName: string | undefined;
    let envCfgEmail: string | undefined;
    let envHooksNull = false;
    let envGpgFalse = false;
    const cfgCount = env.GIT_CONFIG_COUNT ? Number(env.GIT_CONFIG_COUNT) : 0;
    for (let i = 0; i < cfgCount; i++) {
      const k = (env[`GIT_CONFIG_KEY_${i}`] ?? '').toLowerCase();
      const v = env[`GIT_CONFIG_VALUE_${i}`] ?? '';
      if (k === 'user.name') envCfgName = v;
      else if (k === 'user.email') envCfgEmail = v;
      else if (k === 'core.hookspath') {
        if (v !== '/dev/null' && v !== '') return undefined;
        if (v === '/dev/null') envHooksNull = true;
      } else if (k === 'commit.gpgsign') {
        if (v.toLowerCase() !== 'false' && v !== '0') return undefined;
        envGpgFalse = true;
      }
    }
    const globalFlags = inspectGlobalHooksOrGpgSync(env);
    const gpgExplicitFalse = inlineGpgFalse || envGpgFalse
      || parsedLocal.gpgSign?.toLowerCase() === 'false' || parsedLocal.gpgSign === '0';
    if (!gpgExplicitFalse && (parsedLocal.gpgSign !== undefined || globalFlags.hasGpgSign)) {
      return undefined;
    }
    const hooksDisabled = inlineHooksNull || envHooksNull || parsedLocal.hooksPath === '/dev/null';
    if (!hooksDisabled) {
      if (parsedLocal.hooksPath !== undefined || globalFlags.hasHooksPath) return undefined;
      const hooksDir = join(dirs.commonDir, 'hooks');
      if (statSync(hooksDir, { throwIfNoEntry: false })?.isDirectory()) {
        const hookNames = noVerify
          ? ['prepare-commit-msg', 'post-commit']
          : ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit'];
        if (hookNames.some((h) => statSync(join(hooksDir, h), { throwIfNoEntry: false }) !== undefined)) {
          return undefined;
        }
      }
    }
    const resolvedName = inlineName ?? envCfgName ?? parsedLocal.userName;
    const resolvedEmail = inlineEmail ?? envCfgEmail ?? parsedLocal.userEmail;
    const authorName = env.GIT_AUTHOR_NAME ?? resolvedName;
    const authorEmail = env.GIT_AUTHOR_EMAIL ?? resolvedEmail;
    const committerName = env.GIT_COMMITTER_NAME ?? resolvedName;
    const committerEmail = env.GIT_COMMITTER_EMAIL ?? resolvedEmail;
    if (
      !authorName || !authorEmail || !committerName || !committerEmail
      || [authorName, authorEmail, committerName, committerEmail].some((v) => /[\r\n<>]/.test(v))
    ) {
      return undefined;
    }
    const sha = allTracked
      ? tryCommitAllLooseSync(cwd, {
        message: cleanMsg,
        allowEmpty,
        onlyTracked: true,
        authorName,
        authorEmail,
        committerName,
        committerEmail,
      })
      : tryCommitStagedIndexLooseSync(dirs, {
        message: cleanMsg,
        allowEmpty,
        authorName,
        authorEmail,
        committerName,
        committerEmail,
      });
    if (sha === undefined) return undefined;
    return quiet ? '' : `[commit ${sha.slice(0, 7)}] ${cleanMsg.split('\n', 1)[0] ?? ''}\n`;
  }

  if (sub === 'worktree' && rest[1] === 'add') {
    let detach = false;
    let branch: string | undefined;
    const pos: string[] = [];
    for (let i = 2; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) return undefined;
      if (arg === '-q' || arg === '--quiet') continue;
      if (arg === '--detach' || arg === '-d') detach = true;
      else if (arg === '-b' || arg === '-qb') {
        branch = rest[++i];
        if (branch === undefined) return undefined;
      } else if (!arg.startsWith('-')) {
        pos.push(arg);
      } else {
        return undefined;
      }
    }
    if ((detach && branch !== undefined) || (!detach && branch === undefined) || pos.length < 1 || pos.length > 2) {
      return undefined;
    }
    const targetArg = pos[0];
    if (targetArg === undefined) return undefined;
    const baseSha = await tryResolveLooseCommit(cwd, pos[1] ?? 'HEAD');
    if (typeof baseSha !== 'string') return undefined;
    const absTarget = resolve(cwd, targetArg);
    const parentCanonical = await realpath(dirname(absTarget)).catch(() => undefined);
    if (parentCanonical === undefined) return undefined;
    const canonicalTarget = join(parentCanonical, basename(absTarget));
    const ok = await tryAddLinkedWorktreeInProcess(cwd, canonicalTarget, detach ? null : (branch ?? null), baseSha);
    return ok ? '' : undefined;
  }

  if (sub === 'worktree' && rest[1] === 'remove') {
    let force = false;
    let targetArg: string | undefined;
    for (let i = 2; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) return undefined;
      if (arg === '-f' || arg === '--force') force = true;
      else if (arg === '--') {
        if (i !== rest.length - 2) return undefined;
        targetArg = rest[i + 1];
        break;
      } else if (!arg.startsWith('-') && targetArg === undefined) {
        targetArg = arg;
      } else {
        return undefined;
      }
    }
    if (targetArg === undefined) return undefined;
    const absTarget = resolve(cwd, targetArg);
    const parentCanonical = await realpath(dirname(absTarget)).catch(() => undefined);
    if (parentCanonical === undefined) return undefined;
    const canonicalTarget = join(parentCanonical, basename(absTarget));
    const ok = await tryRemoveLinkedWorktreeInProcess(cwd, canonicalTarget, { force });
    return ok ? '' : undefined;
  }

  if (sub === 'checkout' || sub === 'switch') {
    return tryFastCheckoutOrSwitchSync(cwd, rest, env, inlineHooksNull);
  }

  if (sub === 'branch' || sub === 'remote' || sub === 'merge' || sub === 'push') {
    return tryExecGitSyncBody(initialCwd, callerArgs);
  }

  return undefined;
}

export function tryRefreshWorktreeIndexStatCacheSync(worktreeRoot: string): boolean {
  if (process.platform === 'win32') return false;
  const dirs = resolveLocalGitDirsSync(worktreeRoot);
  if (dirs === undefined) return false;
  if (statSync(join(dirs.gitDir, 'index.lock'), { throwIfNoEntry: false }) !== undefined) return false;
  const indexPath = join(dirs.gitDir, 'index');
  let raw: Buffer;
  try {
    raw = readFileSync(indexPath);
  } catch {
    return false;
  }
  if (raw.length < 32 || raw.subarray(0, 4).toString('latin1') !== 'DIRC' || raw.readUInt32BE(4) !== 2) {
    return false;
  }
  const trailerOffset = raw.length - 20;
  const count = raw.readUInt32BE(8);
  if (count > 64) return false;
  if (!createHash('sha1').update(raw.subarray(0, trailerOffset)).digest().equals(raw.subarray(trailerOffset))) {
    return false;
  }
  const copy = Buffer.from(raw);
  let offset = 12;
  for (let i = 0; i < count; i++) {
    if (offset + 62 >= trailerOffset) return false;
    const mode = copy.readUInt32BE(offset + 24);
    if (mode !== 0o100644 && mode !== 0o100755) return false;
    const flags = copy.readUInt16BE(offset + 60);
    if ((flags & 0xf000) !== 0) return false;
    const nulPos = copy.indexOf(0, offset + 62);
    if (nulPos < 0 || nulPos >= trailerOffset) return false;
    const relPath = copy.subarray(offset + 62, nulPos).toString('utf8');
    if (relPath.includes('\ufffd')) return false;
    const st = lstatSync(join(worktreeRoot, relPath), { bigint: true, throwIfNoEntry: false });
    if (st === undefined || !st.isFile() || st.isSymbolicLink()) return false;
    copy.writeUInt32BE(Number(st.ctimeNs / 1_000_000_000n) >>> 0, offset);
    copy.writeUInt32BE(Number(st.ctimeNs % 1_000_000_000n) >>> 0, offset + 4);
    copy.writeUInt32BE(Number(st.mtimeNs / 1_000_000_000n) >>> 0, offset + 8);
    copy.writeUInt32BE(Number(st.mtimeNs % 1_000_000_000n) >>> 0, offset + 12);
    copy.writeUInt32BE(Number(st.dev & 0xffffffffn) >>> 0, offset + 16);
    copy.writeUInt32BE(Number(st.ino & 0xffffffffn) >>> 0, offset + 20);
    copy.writeUInt32BE(Number(st.uid & 0xffffffffn) >>> 0, offset + 28);
    copy.writeUInt32BE(Number(st.gid & 0xffffffffn) >>> 0, offset + 32);
    copy.writeUInt32BE(Number(st.size & 0xffffffffn) >>> 0, offset + 36);
    offset += ((nulPos - offset) + 8) & ~7;
  }
  if (offset > trailerOffset) return false;
  createHash('sha1').update(copy.subarray(0, trailerOffset)).digest().copy(copy, trailerOffset);
  try {
    writeFileSync(indexPath, copy);
    return true;
  } catch {
    return false;
  }
}

function tryResolveLooseCommitSync(worktreeRoot: string, ref: string): string | undefined {
  const dirs = resolveLocalGitDirsSync(worktreeRoot);
  if (dirs === undefined) return undefined;
  if (statSync(join(dirs.commonDir, 'refs', 'replace'), { throwIfNoEntry: false }) !== undefined) return undefined;
  const objectsDirs = resolveObjectsDirs(dirs.commonDir);
  if (objectsDirs === undefined) return undefined;
  if (/^[0-9a-f]{40}$/.test(ref)) {
    return isLooseCommitInDirs(objectsDirs, ref) ? ref : undefined;
  }
  const hasPackedRefs = statSync(join(dirs.commonDir, 'packed-refs'), { throwIfNoEntry: false }) !== undefined;
  const normalizedRef = ref === '@' ? 'HEAD' : ref;
  let current: string | undefined;
  if (
    normalizedRef === 'HEAD'
    || (normalizedRef.startsWith('refs/') && !normalizedRef.includes('..') && !/[~^:@\\*?[{\s]/.test(normalizedRef))
  ) {
    current = normalizedRef;
  } else if (
    !hasPackedRefs && /^[A-Za-z0-9._/-]+$/.test(normalizedRef) && !normalizedRef.includes('..')
    && statSync(join(dirs.gitDir, normalizedRef), { throwIfNoEntry: false }) === undefined
    && statSync(join(dirs.commonDir, normalizedRef), { throwIfNoEntry: false }) === undefined
    && statSync(join(dirs.commonDir, 'refs', normalizedRef), { throwIfNoEntry: false }) === undefined
    && statSync(join(dirs.commonDir, 'refs', 'tags', normalizedRef), { throwIfNoEntry: false }) === undefined
  ) {
    if (statSync(join(dirs.commonDir, 'refs', 'heads', normalizedRef), { throwIfNoEntry: false })?.isFile()) {
      current = `refs/heads/${normalizedRef}`;
    } else if (statSync(join(dirs.commonDir, 'refs', 'remotes', normalizedRef), { throwIfNoEntry: false })?.isFile()) {
      current = `refs/remotes/${normalizedRef}`;
    }
  }
  if (current === undefined) return undefined;
  let refToRead = current;
  for (let depth = 0; depth < 5; depth++) {
    const refPath = refToRead === 'HEAD' ? join(dirs.gitDir, 'HEAD') : join(dirs.commonDir, refToRead);
    let raw: string;
    try {
      raw = readFileSync(refPath, 'utf8');
    } catch {
      return undefined;
    }
    const trimmed = raw.replace(/\r?\n$/, '');
    if (trimmed.startsWith('ref: ')) {
      const next = trimmed.slice('ref: '.length);
      if (!next.startsWith('refs/') || next.includes('..')) return undefined;
      refToRead = next;
      continue;
    }
    return isLooseCommitInDirs(objectsDirs, trimmed) ? trimmed : undefined;
  }
  return undefined;
}

function inspectWorktreeConfigSafetySync(
  dirs: { readonly gitDir: string; readonly commonDir: string },
  env: NodeJS.ProcessEnv,
): { readonly safeForCleanCheck: boolean; readonly safeForUntrackedList: boolean } {
  const unsafe = { safeForCleanCheck: false, safeForUntrackedList: false };
  if (process.platform === 'win32' || env.GIT_INDEX_FILE === '' || !hasBenignGitConfigEnv(env)) return unsafe;
  const home = env.HOME ?? homedir();
  let hasGlobalIgnore = false;
  if (!env.GIT_CONFIG_NOSYSTEM || env.GIT_CONFIG_NOSYSTEM === '0' || env.GIT_CONFIG_NOSYSTEM === 'false') {
    if (env.GIT_CONFIG_SYSTEM !== undefined) {
      if (env.GIT_CONFIG_SYSTEM !== '/dev/null' && env.GIT_CONFIG_SYSTEM !== '') {
        const sys = inspectGlobalConfigChainSync(env.GIT_CONFIG_SYSTEM, home);
        if (!sys.safeNoExcludes) return unsafe;
        if (sys.hasExcludesFile) hasGlobalIgnore = true;
      }
    } else {
      if (cachedSysCfgUnsafeForTree === undefined) {
        const sys = inspectGlobalConfigChainSync('/etc/gitconfig', home);
        cachedSysCfgUnsafeForTree = !sys.safeNoExcludes || sys.hasExcludesFile;
      }
      if (cachedSysCfgUnsafeForTree) return unsafe;
    }
  }
  let localCfg = '';
  try {
    localCfg = readFileSync(join(dirs.commonDir, 'config'), 'utf8');
  } catch {
    return unsafe;
  }
  if (localCfg === '' || unsafeLocalTreeConfig.test(localCfg)) return unsafe;
  if (dirs.gitDir !== dirs.commonDir) {
    let wtCfg = '';
    try { wtCfg = readFileSync(join(dirs.gitDir, 'config.worktree'), 'utf8'); } catch {}
    if (wtCfg !== '' && unsafeLocalTreeConfig.test(wtCfg)) return unsafe;
  }
  const globalPaths = env.GIT_CONFIG_GLOBAL !== undefined
    ? (env.GIT_CONFIG_GLOBAL === '/dev/null' || env.GIT_CONFIG_GLOBAL === '' ? [] : [env.GIT_CONFIG_GLOBAL])
    : [join(home, '.gitconfig'), join(env.XDG_CONFIG_HOME ?? join(home, '.config'), 'git', 'config')];
  for (const gp of globalPaths) {
    const g = inspectGlobalConfigChainSync(gp, home);
    if (!g.safeNoExcludes) return unsafe;
    if (g.hasExcludesFile) hasGlobalIgnore = true;
  }
  if (env.GIT_CONFIG_GLOBAL !== '/dev/null' && env.GIT_ATTR_NOSYSTEM !== '1') {
    const xdgAttr = join(env.XDG_CONFIG_HOME ?? join(home, '.config'), 'git', 'attributes');
    if (statSync(xdgAttr, { throwIfNoEntry: false }) !== undefined) return unsafe;
  }
  if (env.GIT_CONFIG_GLOBAL !== '/dev/null' && !hasGlobalIgnore) {
    const xdgIgnore = join(env.XDG_CONFIG_HOME ?? join(home, '.config'), 'git', 'ignore');
    if (statSync(xdgIgnore, { throwIfNoEntry: false }) !== undefined) hasGlobalIgnore = true;
  }
  if (statSync(join(dirs.commonDir, 'info', 'attributes'), { throwIfNoEntry: false }) !== undefined) return unsafe;
  if (statSync(join(dirs.gitDir, 'info', 'sparse-checkout'), { throwIfNoEntry: false }) !== undefined) return unsafe;
  let excludeRaw = '';
  try { excludeRaw = readFileSync(join(dirs.commonDir, 'info', 'exclude'), 'utf8'); } catch {}
  const hasLocalExclude = !excludeRaw.split(/\r?\n/).every((line) => line.trim() === '' || line.startsWith('#'));
  return {
    safeForCleanCheck: true,
    safeForUntrackedList: !hasGlobalIgnore && !hasLocalExclude,
  };
}

function tryStageAllSync(worktreeRoot: string, dirs: { readonly gitDir: string; readonly commonDir: string }, env: NodeJS.ProcessEnv): boolean {
  let localCfg = '';
  try {
    localCfg = readFileSync(join(dirs.commonDir, 'config'), 'utf8');
  } catch {
    return false;
  }
  if (localCfg === '' || /^\s*objectformat\s*=\s*(?!sha1\s*$)/im.test(localCfg)) return false;
  const safety = inspectWorktreeConfigSafetySync(dirs, env);
  if (!safety.safeForCleanCheck || !safety.safeForUntrackedList) return false;
  const indexPath = join(dirs.gitDir, 'index');
  if (statSync(indexPath, { throwIfNoEntry: false })?.isFile()) {
    try {
      if (parseDircV2RawEntrySlices(readFileSync(indexPath)) === undefined) return false;
    } catch {
      return false;
    }
  }
  const state: {
    filesSeen: number;
    aborted: boolean;
    readonly payloads: Buffer[];
    readonly indexFiles: PendingCommitIndexFile[];
  } = { filesSeen: 0, aborted: false, payloads: [], indexFiles: [] };
  const rootOid = collectDiskCommitTreeSync(worktreeRoot, '', true, 'sha1', state);
  if (state.aborted || rootOid === null) return false;
  state.indexFiles.sort((a, b) => Buffer.compare(a.pathBuf, b.pathBuf));
  const entryBuffers: Buffer[] = [];
  for (const file of state.indexFiles) {
    let st;
    try {
      st = lstatSync(file.fullPath, { bigint: true });
    } catch {
      return false;
    }
    const entryLen = (62 + file.pathBuf.length + 8) & ~7;
    const entry = Buffer.alloc(entryLen);
    entry.writeUInt32BE(Number(st.ctimeNs / 1_000_000_000n) >>> 0, 0);
    entry.writeUInt32BE(Number(st.ctimeNs % 1_000_000_000n) >>> 0, 4);
    entry.writeUInt32BE(Number(st.mtimeNs / 1_000_000_000n) >>> 0, 8);
    entry.writeUInt32BE(Number(st.mtimeNs % 1_000_000_000n) >>> 0, 12);
    entry.writeUInt32BE(Number(st.dev & 0xffffffffn) >>> 0, 16);
    entry.writeUInt32BE(Number(st.ino & 0xffffffffn) >>> 0, 20);
    entry.writeUInt32BE(file.mode, 24);
    entry.writeUInt32BE(Number(st.uid & 0xffffffffn) >>> 0, 28);
    entry.writeUInt32BE(Number(st.gid & 0xffffffffn) >>> 0, 32);
    entry.writeUInt32BE(Number(st.size & 0xffffffffn) >>> 0, 36);
    file.oidBuf.copy(entry, 40);
    entry.writeUInt16BE(Math.min(file.pathBuf.length, 0x0fff), 60);
    file.pathBuf.copy(entry, 62);
    entryBuffers.push(entry);
  }
  try {
    for (const payload of state.payloads) {
      writeLooseSha1ObjectSync(dirs.commonDir, payload);
    }
    const header = Buffer.alloc(12);
    header.write('DIRC', 0, 'latin1');
    header.writeUInt32BE(2, 4);
    header.writeUInt32BE(state.indexFiles.length, 8);
    const indexBody = Buffer.concat([header, ...entryBuffers]);
    const indexTrailer = createHash('sha1').update(indexBody).digest();
    writeFileSync(indexPath, Buffer.concat([indexBody, indexTrailer]));
    return true;
  } catch {
    return false;
  }
}

function tryStageRegularFilesSync(
  worktreeRoot: string,
  dirs: { readonly gitDir: string; readonly commonDir: string },
  relPaths: readonly string[],
  env: NodeJS.ProcessEnv,
): boolean {
  let localCfg = '';
  try {
    localCfg = readFileSync(join(dirs.commonDir, 'config'), 'utf8');
  } catch {
    return false;
  }
  if (localCfg === '' || !/^\s*bare\s*=\s*false\s*$/im.test(localCfg) || unsafeLocalTreeConfig.test(localCfg)) {
    return false;
  }
  const safety = inspectWorktreeConfigSafetySync(dirs, env);
  if (!safety.safeForCleanCheck || !safety.safeForUntrackedList) return false;
  if (statSync(join(worktreeRoot, '.gitignore'), { throwIfNoEntry: false }) !== undefined) return false;
  if (statSync(join(worktreeRoot, '.gitattributes'), { throwIfNoEntry: false }) !== undefined) return false;
  const indexPath = join(dirs.gitDir, 'index');
  let entryMap: Map<string, Buffer> | undefined;
  if (statSync(indexPath, { throwIfNoEntry: false })?.isFile()) {
    try {
      entryMap = parseDircV2RawEntrySlices(readFileSync(indexPath));
    } catch {
      return false;
    }
    if (entryMap === undefined) return false;
  } else {
    entryMap = new Map();
  }
  const payloads: Buffer[] = [];
  for (const relPath of relPaths) {
    const parts = relPath.split('/');
    let parentCur = worktreeRoot;
    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i];
      if (!part) return false;
      parentCur = join(parentCur, part);
      const pst = lstatSync(parentCur, { throwIfNoEntry: false });
      if (pst === undefined || !pst.isDirectory() || pst.isSymbolicLink()) return false;
      if (statSync(join(parentCur, '.gitignore'), { throwIfNoEntry: false }) !== undefined) return false;
      if (statSync(join(parentCur, '.gitattributes'), { throwIfNoEntry: false }) !== undefined) return false;
    }
    const fullPath = join(worktreeRoot, relPath);
    const st = lstatSync(fullPath, { bigint: true, throwIfNoEntry: false });
    if (st === undefined || !st.isFile() || st.isSymbolicLink() || st.size > 524_288n) return false;
    let content: Buffer;
    try {
      content = readFileSync(fullPath);
    } catch {
      return false;
    }
    const blobPayload = Buffer.concat([Buffer.from(`blob ${content.length}\0`, 'latin1'), content]);
    const blobOid = createHash('sha1').update(blobPayload).digest();
    payloads.push(blobPayload);
    const pathBuf = Buffer.from(relPath, 'utf8');
    const exec = (Number(st.mode) & 0o111) !== 0;
    const entryLen = (62 + pathBuf.length + 8) & ~7;
    const entry = Buffer.alloc(entryLen);
    entry.writeUInt32BE(Number(st.ctimeNs / 1_000_000_000n) >>> 0, 0);
    entry.writeUInt32BE(Number(st.ctimeNs % 1_000_000_000n) >>> 0, 4);
    entry.writeUInt32BE(Number(st.mtimeNs / 1_000_000_000n) >>> 0, 8);
    entry.writeUInt32BE(Number(st.mtimeNs % 1_000_000_000n) >>> 0, 12);
    entry.writeUInt32BE(Number(st.dev & 0xffffffffn) >>> 0, 16);
    entry.writeUInt32BE(Number(st.ino & 0xffffffffn) >>> 0, 20);
    entry.writeUInt32BE(exec ? 0o100755 : 0o100644, 24);
    entry.writeUInt32BE(Number(st.uid & 0xffffffffn) >>> 0, 28);
    entry.writeUInt32BE(Number(st.gid & 0xffffffffn) >>> 0, 32);
    entry.writeUInt32BE(Number(st.size & 0xffffffffn) >>> 0, 36);
    blobOid.copy(entry, 40);
    entry.writeUInt16BE(Math.min(pathBuf.length, 0x0fff), 60);
    pathBuf.copy(entry, 62);
    entryMap.set(relPath, entry);
  }
  if (entryMap.size > 64) return false;
  const sorted = [...entryMap.entries()]
    .map(([p, buf]) => ({ path: p, key: Buffer.from(p, 'utf8'), buf }))
    .sort((a, b) => Buffer.compare(a.key, b.key));
  for (let i = 0; i < sorted.length - 1; i++) {
    const cur = sorted[i];
    const next = sorted[i + 1];
    if (cur !== undefined && next !== undefined && next.path.startsWith(`${cur.path}/`)) return false;
  }
  try {
    for (const payload of payloads) {
      writeLooseSha1ObjectSync(dirs.commonDir, payload);
    }
    const header = Buffer.alloc(12);
    header.write('DIRC', 0, 'latin1');
    header.writeUInt32BE(2, 4);
    header.writeUInt32BE(sorted.length, 8);
    const body = Buffer.concat([header, ...sorted.map((s) => s.buf)]);
    const trailer = createHash('sha1').update(body).digest();
    writeFileSync(indexPath, Buffer.concat([body, trailer]));
    return true;
  } catch {
    return false;
  }
}

const globalInitConfigCache = new Map<string, { readonly mtimeMs: number; readonly unsafe: boolean; readonly defaultBranch?: string }>();

function inspectGlobalInitDefaultBranchSync(env: NodeJS.ProcessEnv): string | undefined {
  if (env.GIT_CONFIG_GLOBAL === '/dev/null' && env.GIT_CONFIG_NOSYSTEM === '1') return 'master';
  const home = env.HOME ?? homedir();
  const files: string[] = [];
  if (!env.GIT_CONFIG_NOSYSTEM || env.GIT_CONFIG_NOSYSTEM === '0' || env.GIT_CONFIG_NOSYSTEM === 'false') {
    const sysPath = env.GIT_CONFIG_SYSTEM ?? '/etc/gitconfig';
    if (sysPath !== '/dev/null' && sysPath !== '') files.push(sysPath);
  }
  if (env.GIT_CONFIG_GLOBAL !== undefined) {
    if (env.GIT_CONFIG_GLOBAL !== '/dev/null' && env.GIT_CONFIG_GLOBAL !== '') files.push(env.GIT_CONFIG_GLOBAL);
  } else {
    files.push(join(home, '.gitconfig'), join(env.XDG_CONFIG_HOME ?? join(home, '.config'), 'git', 'config'));
  }
  let resolved = 'master';
  for (const file of files) {
    const st = statSync(file, { throwIfNoEntry: false });
    if (!st?.isFile()) continue;
    let cached = globalInitConfigCache.get(file);
    if (cached === undefined || cached.mtimeMs !== st.mtimeMs) {
      let text = '';
      try { text = readFileSync(file, 'utf8'); } catch { return undefined; }
      if (/templatedir/i.test(text) || (/\[(?:include|includeIf)\b/i.test(text) && /defaultbranch/i.test(text))) {
        cached = { mtimeMs: st.mtimeMs, unsafe: true };
      } else {
        let inInit = false;
        let db: string | undefined;
        let unsafe = false;
        for (const rawLine of text.split(/\r?\n/)) {
          const t = rawLine.trim();
          if (t === '' || t.startsWith('#') || t.startsWith(';')) continue;
          const sec = /^\[([^\]]+)\]$/.exec(t);
          if (sec?.[1] !== undefined) { inInit = /^init$/i.test(sec[1].trim()); continue; }
          if (inInit && /^defaultbranch\b/i.test(t)) {
            const m = /^defaultbranch\s*=\s*([A-Za-z0-9._/-]+)$/i.exec(t);
            if (!m?.[1]) { unsafe = true; break; }
            db = m[1];
          }
        }
        cached = { mtimeMs: st.mtimeMs, unsafe, ...(db !== undefined ? { defaultBranch: db } : {}) };
      }
      globalInitConfigCache.set(file, cached);
    }
    if (cached.unsafe) return undefined;
    if (cached.defaultBranch !== undefined) resolved = cached.defaultBranch;
  }
  return resolved;
}

function isSafeLocalConfigMutation(key: string, value: string): boolean {
  if (/[\0\r\n"\\;#]/.test(value) || value !== value.trim()) return false;
  const lower = key.toLowerCase();
  const dot = lower.indexOf('.');
  if (dot <= 0 || lower.indexOf('.', dot + 1) !== -1) return false;
  const lowerVal = value.toLowerCase();
  if (lower === 'user.name' || lower === 'user.email' || lower === 'core.hookspath') return true;
  if (lower === 'core.precomposeunicode') return lowerVal === 'true' || lowerVal === 'false';
  if (lower === 'commit.gpgsign') return lowerVal === 'false' || lowerVal === '0';
  if (lower === 'core.filemode' || lower === 'core.symlinks' || lower === 'uploadpack.allowfilter') {
    return lowerVal === 'true';
  }
  if (lower === 'status.showuntrackedfiles') {
    return lowerVal === 'no' || lowerVal === 'normal' || lowerVal === 'all';
  }
  if (lower === 'diff.interhunkcontext') {
    return /^\d+$/.test(lowerVal);
  }
  if (lower === 'diff.suppressblankempty') {
    return lowerVal === 'true' || lowerVal === 'false';
  }
  return false;
}

function isCleanWorktreeAtHeadSync(
  worktreeRoot: string,
  dirs: { readonly gitDir: string; readonly commonDir: string },
  headSha: string,
  env: NodeJS.ProcessEnv,
): { readonly headTree: string; readonly diskFiles: ReadonlyMap<string, DiskFileEntry> } | undefined {
  if (!inspectWorktreeConfigSafetySync(dirs, env).safeForCleanCheck) return undefined;
  const objectsDirs = resolveObjectsDirs(dirs.commonDir);
  const headTree = objectsDirs === undefined ? undefined : readLooseCommitTreeInDirs(objectsDirs, headSha);
  if (headTree === undefined) return undefined;
  const indexPath = join(dirs.gitDir, 'index');
  let indexEntries: Map<string, DiskFileEntry> | undefined;
  if (statSync(indexPath, { throwIfNoEntry: false })?.isFile()) {
    try { indexEntries = parseDircV2RegularEntries(readFileSync(indexPath)); } catch {}
  } else {
    indexEntries = new Map();
  }
  if (indexEntries === undefined) return undefined;
  const state: DiskTreeWalkState = { filesSeen: 0, aborted: false, files: new Map() };
  const diskOid = computeDiskTreeOid(worktreeRoot, '', true, state);
  if (state.aborted || diskOid === null || diskOid.toString('hex') !== headTree || indexEntries.size !== state.files.size) {
    return undefined;
  }
  for (const [p, d] of state.files) {
    const ie = indexEntries.get(p);
    if (ie === undefined || ie.mode !== d.mode || !ie.oid.equals(d.oid)) return undefined;
  }
  return { headTree, diskFiles: state.files };
}

function tryFastCheckoutOrSwitchSync(
  cwd: string,
  rest: readonly string[],
  env: NodeJS.ProcessEnv,
  inlineHooksNull: boolean,
): string | undefined {
  const isSwitch = rest[0] === 'switch';
  let createBranch: string | undefined;
  let detach = false;
  let targetArg: string | undefined;
  for (let i = 1; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === undefined) return undefined;
    if (arg === '-q' || arg === '--quiet') continue;
    if ((!isSwitch && (arg === '-b' || arg === '-qb')) || (isSwitch && (arg === '-c' || arg === '-qc'))) {
      createBranch = rest[++i];
      if (createBranch === undefined) return undefined;
    } else if (arg === '--detach' || arg === '-d' || arg === '-qd') {
      detach = true;
    } else if (!arg.startsWith('-') && targetArg === undefined) {
      targetArg = arg;
    } else {
      return undefined;
    }
  }
  const dirs = resolveLocalGitDirsSync(cwd);
  if (dirs === undefined) return undefined;
  let canonicalCwd: string;
  try { canonicalCwd = realpathSync(cwd); } catch { return undefined; }
  const isRoot = dirs.gitDir === dirs.commonDir
    ? basename(dirs.commonDir) === '.git' && dirname(dirs.commonDir) === canonicalCwd
    : lstatSync(join(canonicalCwd, '.git'), { throwIfNoEntry: false })?.isFile() === true;
  if (!isRoot) return undefined;
  if (statSync(join(dirs.commonDir, 'packed-refs'), { throwIfNoEntry: false }) !== undefined) return undefined;
  if (statSync(join(dirs.gitDir, 'index.lock'), { throwIfNoEntry: false }) !== undefined) return undefined;
  let localCfg = '';
  try { localCfg = readFileSync(join(dirs.commonDir, 'config'), 'utf8'); } catch { return undefined; }
  if (localCfg === '' || !/^\s*bare\s*=\s*false\s*$/im.test(localCfg) || unsafeLocalTreeConfig.test(localCfg)) return undefined;
  const parsedLocal = parsePlainLocalCommitConfig(localCfg);
  if (parsedLocal === undefined) return undefined;
  const hooksDisabled = inlineHooksNull || parsedLocal.hooksPath === '/dev/null';
  if (!hooksDisabled) {
    if (parsedLocal.hooksPath !== undefined || inspectGlobalHooksOrGpgSync(env).hasHooksPath) return undefined;
    if (statSync(join(dirs.commonDir, 'hooks', 'post-checkout'), { throwIfNoEntry: false }) !== undefined) return undefined;
  }

  if (createBranch !== undefined && !detach && targetArg === undefined) {
    if (!isSimpleValidBranchName(createBranch)) return undefined;
    const newRefFile = join(dirs.commonDir, 'refs', 'heads', createBranch);
    if (lstatSync(newRefFile, { throwIfNoEntry: false }) !== undefined || statSync(`${newRefFile}.lock`, { throwIfNoEntry: false }) !== undefined) {
      return undefined;
    }
    const headSha = tryResolveLooseCommitSync(canonicalCwd, 'HEAD');
    try {
      if (headSha !== undefined) {
        mkdirSync(dirname(newRefFile), { recursive: true });
        writeFileSync(newRefFile, `${headSha}\n`);
      }
      writeFileSync(join(dirs.gitDir, 'HEAD'), `ref: refs/heads/${createBranch}\n`);
      return '';
    } catch {
      return undefined;
    }
  }

  if (createBranch !== undefined) return undefined;
  if (!detach && targetArg === undefined) return undefined;
  const currentHeadSha = tryResolveLooseCommitSync(canonicalCwd, 'HEAD');
  if (currentHeadSha === undefined) return undefined;
  const cleanInfo = isCleanWorktreeAtHeadSync(canonicalCwd, dirs, currentHeadSha, env);
  if (cleanInfo === undefined) return undefined;

  let nextHeadContent: string;
  let targetSha: string | undefined;
  if (detach) {
    targetSha = tryResolveLooseCommitSync(canonicalCwd, targetArg ?? 'HEAD');
    if (targetSha === undefined) return undefined;
    nextHeadContent = `${targetSha}\n`;
  } else {
    const br = targetArg;
    if (br === undefined || !isSimpleValidBranchName(br)) return undefined;
    const branchFile = join(dirs.commonDir, 'refs', 'heads', br);
    if (!statSync(branchFile, { throwIfNoEntry: false })?.isFile()) return undefined;
    const wtBase = join(dirs.commonDir, 'worktrees');
    if (statSync(wtBase, { throwIfNoEntry: false })?.isDirectory()) {
      try {
        for (const wtName of readdirSync(wtBase)) {
          const wtDir = join(wtBase, wtName);
          if (realpathSync(wtDir) === dirs.gitDir) continue;
          const h = readFileSync(join(wtDir, 'HEAD'), 'utf8').replace(/\r?\n$/, '');
          if (h === `ref: refs/heads/${br}`) return undefined;
        }
      } catch {
        return undefined;
      }
    }
    try {
      const raw = readFileSync(branchFile, 'utf8').replace(/\r?\n$/, '');
      if (!/^[0-9a-f]{40}$/.test(raw)) return undefined;
      targetSha = raw;
    } catch {
      return undefined;
    }
    nextHeadContent = `ref: refs/heads/${br}\n`;
  }

  const objectsDirs = resolveObjectsDirs(dirs.commonDir);
  if (objectsDirs === undefined) return undefined;
  const targetTree = readLooseCommitTreeInDirs(objectsDirs, targetSha);
  if (targetTree === undefined) return undefined;
  if (targetTree === cleanInfo.headTree) {
    try {
      writeFileSync(join(dirs.gitDir, 'HEAD'), nextHeadContent);
      return '';
    } catch {
      return undefined;
    }
  }

  const nextFiles: {
    readonly relPath: string;
    readonly pathBuf: Buffer;
    readonly exec: boolean;
    readonly oidBuf: Buffer;
    readonly bytes: Buffer;
  }[] = [];
  const dirsToCreate: string[] = [];
  let visited = 0;
  const walk = (oid: string, prefix: string): boolean => {
    visited += 1;
    if (visited > 128 || nextFiles.length > 64) return false;
    const map = parseLooseTreeMapInDirs(objectsDirs, oid);
    if (map === undefined) return false;
    const seenLower = new Set<string>();
    for (const [name, entry] of map) {
      if (name === '.' || name === '..' || name === '.git' || name === '.gitignore' || name === '.gitattributes') return false;
      const lower = name.toLowerCase();
      if (seenLower.has(lower)) return false;
      seenLower.add(lower);
      const rel = prefix === '' ? name : `${prefix}/${name}`;
      if (entry.mode === '040000') {
        dirsToCreate.push(rel);
        if (!walk(entry.oid, rel)) return false;
      } else if (entry.mode === '100644' || entry.mode === '100755') {
        if (nextFiles.length >= 64) return false;
        const bytes = readLooseBlobBytesInDirs(objectsDirs, entry.oid, 262_144);
        if (bytes === undefined || bytes.length > 524_288) return false;
        nextFiles.push({
          relPath: rel,
          pathBuf: Buffer.from(rel, 'utf8'),
          exec: entry.mode === '100755',
          oidBuf: Buffer.from(entry.oid, 'hex'),
          bytes,
        });
      } else {
        return false;
      }
    }
    return true;
  };
  if (!walk(targetTree, '')) return undefined;
  const nextPathSet = new Set(nextFiles.map((f) => f.relPath));
  const nextDirSet = new Set(dirsToCreate);
  for (const oldPath of cleanInfo.diskFiles.keys()) {
    if (nextDirSet.has(oldPath)) return undefined;
  }
  for (const f of nextFiles) {
    let p = dirname(f.relPath);
    while (p !== '.' && p !== '') {
      if (cleanInfo.diskFiles.has(p) && nextPathSet.has(p)) return undefined;
      p = dirname(p);
    }
  }
  nextFiles.sort((a, b) => Buffer.compare(a.pathBuf, b.pathBuf));
  try {
    for (const oldPath of cleanInfo.diskFiles.keys()) {
      if (!nextPathSet.has(oldPath)) {
        unlinkSync(join(canonicalCwd, oldPath));
        let parentRel = dirname(oldPath);
        while (parentRel !== '.' && parentRel !== '') {
          const absParent = join(canonicalCwd, parentRel);
          if (readdirSync(absParent).length > 0) break;
          rmdirSync(absParent);
          parentRel = dirname(parentRel);
        }
      }
    }
    for (const d of dirsToCreate) {
      mkdirSync(join(canonicalCwd, d), { recursive: true });
    }
    const entryBuffers: Buffer[] = [];
    for (const file of nextFiles) {
      const fullPath = join(canonicalCwd, file.relPath);
      const prev = cleanInfo.diskFiles.get(file.relPath);
      const targetMode = file.exec ? 0o100755 : 0o100644;
      if (prev === undefined || prev.mode !== targetMode || !prev.oid.equals(file.oidBuf)) {
        if (prev !== undefined && prev.mode !== targetMode) unlinkSync(fullPath);
        writeFileSync(fullPath, file.bytes, { mode: file.exec ? 0o755 : 0o644 });
      }
      const st = lstatSync(fullPath, { bigint: true });
      const entryLen = (62 + file.pathBuf.length + 8) & ~7;
      const entry = Buffer.alloc(entryLen);
      entry.writeUInt32BE(Number(st.ctimeNs / 1_000_000_000n) >>> 0, 0);
      entry.writeUInt32BE(Number(st.ctimeNs % 1_000_000_000n) >>> 0, 4);
      entry.writeUInt32BE(Number(st.mtimeNs / 1_000_000_000n) >>> 0, 8);
      entry.writeUInt32BE(Number(st.mtimeNs % 1_000_000_000n) >>> 0, 12);
      entry.writeUInt32BE(Number(st.dev & 0xffffffffn) >>> 0, 16);
      entry.writeUInt32BE(Number(st.ino & 0xffffffffn) >>> 0, 20);
      entry.writeUInt32BE(targetMode, 24);
      entry.writeUInt32BE(Number(st.uid & 0xffffffffn) >>> 0, 28);
      entry.writeUInt32BE(Number(st.gid & 0xffffffffn) >>> 0, 32);
      entry.writeUInt32BE(Number(st.size & 0xffffffffn) >>> 0, 36);
      file.oidBuf.copy(entry, 40);
      entry.writeUInt16BE(Math.min(file.pathBuf.length, 0x0fff), 60);
      file.pathBuf.copy(entry, 62);
      entryBuffers.push(entry);
    }
    const header = Buffer.alloc(12);
    header.write('DIRC', 0, 'latin1');
    header.writeUInt32BE(2, 4);
    header.writeUInt32BE(nextFiles.length, 8);
    const body = Buffer.concat([header, ...entryBuffers]);
    const trailer = createHash('sha1').update(body).digest();
    writeFileSync(join(dirs.gitDir, 'index'), Buffer.concat([body, trailer]));
    writeFileSync(join(dirs.gitDir, 'HEAD'), nextHeadContent);
    return '';
  } catch {
    return undefined;
  }
}

function tryAddLinkedWorktreeSync(
  repoRoot: string,
  worktreePath: string,
  branchName: string | null,
  baseSha: string,
): boolean {
  if ((branchName !== null && !isSimpleValidBranchName(branchName)) || !/^[0-9a-f]{40}$/.test(baseSha)) return false;
  if (lstatSync(worktreePath, { throwIfNoEntry: false }) !== undefined) return false;
  const parentDir = dirname(worktreePath);
  try {
    if (realpathSync(parentDir) !== parentDir) return false;
  } catch {
    return false;
  }
  const dirs = resolveLocalGitDirsSync(repoRoot);
  if (dirs === undefined || basename(dirs.commonDir) !== '.git') return false;
  if (statSync(join(dirs.commonDir, 'packed-refs'), { throwIfNoEntry: false }) !== undefined) return false;
  let localCfg = '';
  try { localCfg = readFileSync(join(dirs.commonDir, 'config'), 'utf8'); } catch { return false; }
  if (localCfg === '' || !/^\s*bare\s*=\s*false\s*$/im.test(localCfg) || unsafeLocalTreeConfig.test(localCfg)) return false;
  const branchRef = branchName === null ? null : `refs/heads/${branchName}`;
  const refFilePath = branchRef === null ? null : join(dirs.commonDir, branchRef);
  if (refFilePath !== null && lstatSync(refFilePath, { throwIfNoEntry: false }) !== undefined) return false;
  let primaryHead = '';
  try { primaryHead = readFileSync(join(dirs.commonDir, 'HEAD'), 'utf8').replace(/\r?\n$/, ''); } catch { return false; }
  if (branchRef !== null && primaryHead === `ref: ${branchRef}`) return false;
  const wtBase = join(dirs.commonDir, 'worktrees');
  if (statSync(wtBase, { throwIfNoEntry: false })?.isDirectory()) {
    try {
      for (const entryName of readdirSync(wtBase)) {
        const adminDir = join(wtBase, entryName);
        const gd = resolve(adminDir, readFileSync(join(adminDir, 'gitdir'), 'utf8').replace(/\r?\n$/, ''));
        if (dirname(gd) === worktreePath) return false;
        const h = readFileSync(join(adminDir, 'HEAD'), 'utf8').replace(/\r?\n$/, '');
        if (branchRef !== null && h === `ref: ${branchRef}`) return false;
      }
    } catch {
      return false;
    }
  }
  const objectsDirs = resolveObjectsDirs(dirs.commonDir);
  if (objectsDirs === undefined) return false;
  const treeSha = readLooseCommitTreeInDirs(objectsDirs, baseSha);
  if (treeSha === undefined) return false;
  const pendingFiles: {
    readonly relPath: string;
    readonly pathBuf: Buffer;
    readonly exec: boolean;
    readonly oidBuf: Buffer;
    readonly bytes: Buffer;
  }[] = [];
  const dirsToCreate: string[] = [];
  let visited = 0;
  const walk = (oid: string, prefix: string): boolean => {
    visited += 1;
    if (visited > 128 || pendingFiles.length > 64) return false;
    const raw = tryReadLooseObjectFromDirs(objectsDirs, oid, 262_144);
    if (raw === undefined) return false;
    const nul = raw.indexOf(0);
    if (nul < 5 || raw.subarray(0, 5).toString('latin1') !== 'tree ') return false;
    const seenLower = new Set<string>();
    let offset = nul + 1;
    while (offset < raw.length) {
      const sp = raw.indexOf(0x20, offset);
      if (sp < 0) return false;
      const entryNul = raw.indexOf(0x00, sp + 1);
      if (entryNul < 0 || entryNul + 21 > raw.length) return false;
      const mode = raw.subarray(offset, sp).toString('latin1');
      const nameBytes = raw.subarray(sp + 1, entryNul);
      if (nameBytes.length === 0) return false;
      for (const b of nameBytes) {
        if (b < 0x20 || b >= 0x7f || b === 0x2f) return false;
      }
      const name = nameBytes.toString('latin1');
      if (name === '.' || name === '..' || name === '.git' || name === '.gitignore' || name === '.gitattributes') return false;
      const lower = name.toLowerCase();
      if (seenLower.has(lower)) return false;
      seenLower.add(lower);
      const oidBuf = Buffer.from(raw.subarray(entryNul + 1, entryNul + 21));
      const oidHex = oidBuf.toString('hex');
      offset = entryNul + 21;
      const rel = prefix === '' ? name : `${prefix}/${name}`;
      if (mode === '40000' || mode === '040000') {
        dirsToCreate.push(rel);
        if (!walk(oidHex, rel)) return false;
      } else if (mode === '100644' || mode === '100755') {
        if (pendingFiles.length >= 64) return false;
        const bytes = readLooseBlobBytesInDirs(objectsDirs, oidHex, 262_144);
        if (bytes === undefined || bytes.length > 524_288) return false;
        pendingFiles.push({
          relPath: rel,
          pathBuf: Buffer.from(rel, 'latin1'),
          exec: mode === '100755',
          oidBuf,
          bytes,
        });
      } else {
        return false;
      }
    }
    return true;
  };
  if (!walk(treeSha, '')) return false;
  pendingFiles.sort((a, b) => Buffer.compare(a.pathBuf, b.pathBuf));
  try {
    mkdirSync(wtBase, { recursive: true });
    const rawBaseId = basename(worktreePath).replace(/[^A-Za-z0-9._-]+/g, '-') || 'wt';
    let adminId = rawBaseId;
    let suffix = 1;
    while (existsSync(join(wtBase, adminId))) {
      adminId = `${rawBaseId}-${suffix++}`;
    }
    const wtAdmin = join(wtBase, adminId);
    if (refFilePath !== null) {
      mkdirSync(dirname(refFilePath), { recursive: true });
      writeFileSync(refFilePath, `${baseSha}\n`);
    }
    mkdirSync(wtAdmin, { recursive: true });
    mkdirSync(worktreePath, { recursive: true });
    writeFileSync(join(wtAdmin, 'gitdir'), `${join(worktreePath, '.git')}\n`);
    writeFileSync(join(wtAdmin, 'commondir'), '../..\n');
    writeFileSync(join(wtAdmin, 'HEAD'), branchRef === null ? `${baseSha}\n` : `ref: ${branchRef}\n`);
    writeFileSync(join(worktreePath, '.git'), `gitdir: ${wtAdmin}\n`);
    for (const dirRel of dirsToCreate) {
      mkdirSync(join(worktreePath, dirRel), { recursive: true });
    }
    const entryBuffers: Buffer[] = [];
    for (const file of pendingFiles) {
      const fullPath = join(worktreePath, file.relPath);
      writeFileSync(fullPath, file.bytes, { mode: file.exec ? 0o755 : 0o644 });
      const st = lstatSync(fullPath, { bigint: true });
      const entryLen = (62 + file.pathBuf.length + 8) & ~7;
      const entry = Buffer.alloc(entryLen);
      entry.writeUInt32BE(Number(st.ctimeNs / 1_000_000_000n) >>> 0, 0);
      entry.writeUInt32BE(Number(st.ctimeNs % 1_000_000_000n) >>> 0, 4);
      entry.writeUInt32BE(Number(st.mtimeNs / 1_000_000_000n) >>> 0, 8);
      entry.writeUInt32BE(Number(st.mtimeNs % 1_000_000_000n) >>> 0, 12);
      entry.writeUInt32BE(Number(st.dev & 0xffffffffn) >>> 0, 16);
      entry.writeUInt32BE(Number(st.ino & 0xffffffffn) >>> 0, 20);
      entry.writeUInt32BE(file.exec ? 0o100755 : 0o100644, 24);
      entry.writeUInt32BE(Number(st.uid & 0xffffffffn) >>> 0, 28);
      entry.writeUInt32BE(Number(st.gid & 0xffffffffn) >>> 0, 32);
      entry.writeUInt32BE(Number(st.size & 0xffffffffn) >>> 0, 36);
      file.oidBuf.copy(entry, 40);
      entry.writeUInt16BE(Math.min(file.pathBuf.length, 0x0fff), 60);
      file.pathBuf.copy(entry, 62);
      entryBuffers.push(entry);
    }
    const header = Buffer.alloc(12);
    header.write('DIRC', 0, 'latin1');
    header.writeUInt32BE(2, 4);
    header.writeUInt32BE(pendingFiles.length, 8);
    const body = Buffer.concat([header, ...entryBuffers]);
    const trailer = createHash('sha1').update(body).digest();
    writeFileSync(join(wtAdmin, 'index'), Buffer.concat([body, trailer]));
    return true;
  } catch {
    return false;
  }
}

function tryExecGitSyncBody(initialCwd: string, callerArgs: readonly string[]): string | undefined {
  if (process.platform === 'win32' || !isSystemGitActive() || hasGitEnvOverride() || !hasBenignGitConfigEnv()) {
    return undefined;
  }
  const env = ambientEnv();
  if (env.GIT_SHALLOW_FILE || env.GIT_GRAFT_FILE || env.GIT_INDEX_FILE) return undefined;
  let cwd = initialCwd;
  let inlineName: string | undefined;
  let inlineEmail: string | undefined;
  let inlineHooksNull = false;
  let inlineGpgFalse = false;
  let idx = 0;
  while (
    callerArgs[idx] === '-c'
    || callerArgs[idx] === '-C'
    || callerArgs[idx] === '--no-optional-locks'
    || callerArgs[idx] === '--no-replace-objects'
  ) {
    if (callerArgs[idx] === '-C') {
      const nextDir = callerArgs[idx + 1];
      if (!nextDir) return undefined;
      cwd = resolve(cwd, nextDir);
      idx += 2;
      continue;
    }
    if (callerArgs[idx] !== '-c') {
      idx += 1;
      continue;
    }
    const pair = callerArgs[idx + 1];
    if (pair === undefined || !isBenignInlineConfigPair(pair)) return undefined;
    const eq = pair.indexOf('=');
    const key = pair.slice(0, eq).toLowerCase();
    const val = pair.slice(eq + 1);
    if (key === 'user.name') inlineName = val;
    else if (key === 'user.email') inlineEmail = val;
    else if (key === 'commit.gpgsign') inlineGpgFalse = true;
    else if (key === 'core.hookspath') inlineHooksNull = val === '/dev/null';
    idx += 2;
  }
  const rest = idx === 0 ? callerArgs : callerArgs.slice(idx);
  const sub = rest[0];

  if (sub === 'rev-parse') {
    if (rest.length === 3 && rest[1] === '--path-format=absolute') {
      const dirs = resolveLocalGitDirsSync(cwd);
      if (dirs !== undefined) {
        if (rest[2] === '--git-common-dir') return `${dirs.commonDir}\n`;
        if (rest[2] === '--git-dir') return `${dirs.gitDir}\n`;
      }
      return undefined;
    }
    let target: string | undefined;
    if (rest.length === 2 && rest[1] !== undefined && !rest[1].startsWith('-')) target = rest[1];
    else if (rest.length === 3 && rest[1] === '--verify' && rest[2] !== undefined && !rest[2].startsWith('-')) target = rest[2];
    else if (rest.length === 4 && rest[1] === '--verify' && (rest[2] === '--quiet' || rest[2] === '--end-of-options') && rest[3] !== undefined) target = rest[3];
    if (target !== undefined && !target.endsWith('^{tree}')) {
      const commitRef = target.endsWith('^{commit}') ? target.slice(0, -'^{commit}'.length) : target;
      if (!commitRef.includes(':') && !commitRef.includes('^') && !commitRef.includes('~')) {
        const sha = tryResolveLooseCommitSync(cwd, commitRef);
        if (sha !== undefined) return `${sha}\n`;
      }
    }
    return undefined;
  }

  if (sub === 'symbolic-ref') {
    if (
      (rest.length === 2 && rest[1] === 'HEAD')
      || (rest.length === 3 && (rest[1] === '--quiet' || rest[1] === '--short') && rest[2] === 'HEAD')
    ) {
      const dirs = resolveLocalGitDirsSync(cwd);
      if (dirs === undefined) return undefined;
      try {
        const raw = readFileSync(join(dirs.gitDir, 'HEAD'), 'utf8').replace(/\r?\n$/, '');
        if (raw.startsWith('ref: refs/')) {
          const ref = raw.slice('ref: '.length);
          if (rest[1] === '--short') {
            return ref.startsWith('refs/heads/') ? `${ref.slice('refs/heads/'.length)}\n` : undefined;
          }
          return `${ref}\n`;
        }
      } catch {}
      return undefined;
    }
    if (rest.length === 3 && rest[1] !== undefined && rest[2] !== undefined) {
      const sym = rest[1];
      const target = rest[2];
      if (
        sym.startsWith('refs/') && target.startsWith('refs/')
        && !sym.includes('..') && !target.includes('..') && !sym.endsWith('.lock')
        && !/[~^:@\\*?[{\s]/.test(sym) && !/[~^:@\\*?[{\s]/.test(target)
      ) {
        const dirs = resolveLocalGitDirsSync(cwd);
        if (dirs !== undefined && statSync(join(dirs.commonDir, 'packed-refs'), { throwIfNoEntry: false }) === undefined) {
          const symFile = join(dirs.commonDir, sym);
          if (statSync(`${symFile}.lock`, { throwIfNoEntry: false }) === undefined) {
            try {
              mkdirSync(dirname(symFile), { recursive: true });
              writeFileSync(symFile, `ref: ${target}\n`);
              return '';
            } catch {}
          }
        }
      }
    }
    return undefined;
  }

  if (sub === 'status' && rest.length >= 2) {
    const flags = rest.slice(1);
    if (
      (flags.includes('--porcelain') || flags.includes('--porcelain=v1'))
      && flags.every((f) => f === '--porcelain' || f === '--porcelain=v1' || f === '-z' || f === '--untracked-files=all' || f === '-uall' || f === '-u')
    ) {
      const dirs = resolveLocalGitDirsSync(cwd);
      const headSha = tryResolveLooseCommitSync(cwd, 'HEAD');
      if (dirs !== undefined && headSha !== undefined && isCleanWorktreeAtHeadSync(cwd, dirs, headSha, env) !== undefined) {
        return '';
      }
    }
    return undefined;
  }

  if (sub === 'update-ref' && rest.length === 3 && rest[1] !== undefined && rest[2] !== undefined) {
    const ref = rest[1];
    if (
      (ref.startsWith('refs/heads/') || ref.startsWith('refs/remotes/'))
      && !ref.includes('..') && !ref.endsWith('.lock') && !/[~^:@\\*?[{\s]/.test(ref)
    ) {
      const dirs = resolveLocalGitDirsSync(cwd);
      if (dirs !== undefined && statSync(join(dirs.commonDir, 'packed-refs'), { throwIfNoEntry: false }) === undefined) {
        let localCfg = '';
        try { localCfg = readFileSync(join(dirs.commonDir, 'config'), 'utf8'); } catch {}
        const parsedLocal = localCfg === '' ? undefined : parsePlainLocalCommitConfig(localCfg);
        const hooksDisabled = inlineHooksNull || parsedLocal?.hooksPath === '/dev/null';
        const hooksClean = hooksDisabled || (
          parsedLocal !== undefined
          && parsedLocal.hooksPath === undefined
          && !inspectGlobalHooksOrGpgSync(env).hasHooksPath
          && statSync(join(dirs.commonDir, 'hooks', 'reference-transaction'), { throwIfNoEntry: false }) === undefined
        );
        const refFile = join(dirs.commonDir, ref);
        if (hooksClean && statSync(`${refFile}.lock`, { throwIfNoEntry: false }) === undefined) {
          const sha = tryResolveLooseCommitSync(cwd, rest[2]);
          if (sha !== undefined) {
            try {
              mkdirSync(dirname(refFile), { recursive: true });
              writeFileSync(refFile, `${sha}\n`);
              return '';
            } catch {}
          }
        }
      }
    }
    return undefined;
  }

  if (
    sub === 'init'
    && (process.platform === 'darwin' || process.platform === 'linux')
    && !env.GIT_TEMPLATE_DIR && !env.GIT_DEFAULT_BRANCH && !env.GIT_DEFAULT_HASH
  ) {
    let quiet = false;
    let bare = false;
    let objectFormat: 'sha1' | 'sha256' = 'sha1';
    let branch: string | undefined;
    let targetArg: string | undefined;
    for (let i = 1; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) return undefined;
      if (arg === '-q' || arg === '--quiet') quiet = true;
      else if (arg === '--bare') bare = true;
      else if (arg === '--template=' || arg === '--object-format=sha1') continue;
      else if (arg === '--object-format=sha256') objectFormat = 'sha256';
      else if (arg === '-b' || arg === '-qb' || arg === '--initial-branch') {
        if (arg === '-qb') quiet = true;
        branch = rest[++i];
        if (branch === undefined) return undefined;
      } else if (arg.startsWith('--initial-branch=')) {
        branch = arg.slice('--initial-branch='.length);
      } else if (!arg.startsWith('-') && targetArg === undefined) {
        targetArg = arg;
      } else {
        return undefined;
      }
    }
    branch ??= inspectGlobalInitDefaultBranchSync(env);
    if (branch === undefined || !isSimpleValidBranchName(branch)) return undefined;
    const targetDir = targetArg === undefined ? cwd : resolve(cwd, targetArg);
    if (targetArg === undefined && !statSync(targetDir, { throwIfNoEntry: false })?.isDirectory()) return undefined;
    const dotGit = bare ? targetDir : join(targetDir, '.git');
    if (lstatSync(bare ? join(dotGit, 'HEAD') : dotGit, { throwIfNoEntry: false }) !== undefined) return undefined;
    try {
      for (const dir of ['objects/info', 'objects/pack', 'refs/heads', 'refs/tags']) {
        mkdirSync(join(dotGit, dir), { recursive: true });
      }
      writeFileSync(join(dotGit, 'HEAD'), `ref: refs/heads/${branch}\n`);
      const darwinLines = process.platform === 'darwin' ? '\tignorecase = true\n\tprecomposeunicode = true\n' : '';
      const repoVer = objectFormat === 'sha256' ? '1' : '0';
      const extLines = objectFormat === 'sha256' ? '[extensions]\n\tobjectformat = sha256\n' : '';
      writeFileSync(
        join(dotGit, 'config'),
        bare
          ? `[core]\n\trepositoryformatversion = ${repoVer}\n\tfilemode = true\n\tbare = true\n${darwinLines}${extLines}`
          : `[core]\n\trepositoryformatversion = ${repoVer}\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n${darwinLines}${extLines}`,
      );
      return quiet ? '' : `Initialized empty Git repository in ${realpathSync(dotGit)}/\n`;
    } catch {
      return undefined;
    }
  }

  if (sub === 'config') {
    let key: string | undefined;
    let value: string | undefined;
    if (rest.length === 3) { key = rest[1]; value = rest[2]; }
    else if (rest.length === 4 && rest[1] === '--local') { key = rest[2]; value = rest[3]; }
    if (key === undefined || value === undefined || !isSafeLocalConfigMutation(key, value)) return undefined;
    const dirs = resolveLocalGitDirsSync(cwd);
    if (dirs === undefined || dirs.gitDir !== dirs.commonDir) return undefined;
    const cfgPath = join(dirs.commonDir, 'config');
    let existing = '';
    try { existing = readFileSync(cfgPath, 'utf8'); } catch { return undefined; }
    if (existing === '' || /\[(?:include|includeIf)\b|worktreeConfig/i.test(existing)) return undefined;
    const dot = key.indexOf('.');
    const prefix = existing.endsWith('\n') ? existing : `${existing}\n`;
    try {
      writeFileSync(cfgPath, `${prefix}[${key.slice(0, dot)}]\n\t${key.slice(dot + 1)} = ${value}\n`);
      return '';
    } catch {
      return undefined;
    }
  }

  if (sub === 'add' && rest.length >= 2) {
    const dirs = resolveLocalGitDirsSync(cwd);
    if (dirs === undefined) return undefined;
    if (statSync(join(dirs.gitDir, 'index.lock'), { throwIfNoEntry: false }) !== undefined) return undefined;
    let canonicalCwd: string;
    try { canonicalCwd = realpathSync(cwd); } catch { return undefined; }
    const isRoot = dirs.gitDir === dirs.commonDir
      ? basename(dirs.commonDir) === '.git' && dirname(dirs.commonDir) === canonicalCwd
      : lstatSync(join(canonicalCwd, '.git'), { throwIfNoEntry: false })?.isFile() === true;
    if (!isRoot) return undefined;
    const isStageAll = (
      (rest.length === 2 && (rest[1] === '-A' || rest[1] === '.' || rest[1] === '--all'))
      || (rest.length === 3 && ((rest[1] === '--all' && rest[2] === '--') || (rest[1] === '-A' && rest[2] === '.')))
    );
    if (isStageAll) {
      return tryStageAllSync(canonicalCwd, dirs, env) ? '' : undefined;
    }
    const rawFiles = rest[1] === '--' ? rest.slice(2) : rest.slice(1);
    if (
      rawFiles.length >= 1 && rawFiles.length <= 8
      && rawFiles.every((f) => (
        !f.startsWith('-') && !f.startsWith('/') && !f.endsWith('/')
        && !/[\0\r\n*?[\\:]/.test(f) && f === f.normalize('NFC')
        && f.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..' && seg !== '.git' && seg !== '.gitignore' && seg !== '.gitattributes')
      ))
    ) {
      return tryStageRegularFilesSync(canonicalCwd, dirs, rawFiles, env) ? '' : undefined;
    }
    return undefined;
  }

  if (sub === 'commit' && !env.GIT_AUTHOR_DATE && !env.GIT_COMMITTER_DATE) {
    let quiet = false;
    let allTracked = false;
    let allowEmpty = false;
    let noVerify = false;
    let message: string | undefined;
    for (let i = 1; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) return undefined;
      if (arg === '-q' || arg === '--quiet') quiet = true;
      else if (arg === '-a' || arg === '--all') allTracked = true;
      else if (arg === '--allow-empty') allowEmpty = true;
      else if (arg === '-n' || arg === '--no-verify') noVerify = true;
      else if (arg === '-m' || arg === '--message') {
        if (message !== undefined) return undefined;
        message = rest[++i];
      } else if (arg.startsWith('--message=')) {
        if (message !== undefined) return undefined;
        message = arg.slice('--message='.length);
      } else if (/^-[qamn]+$/.test(arg)) {
        const flags = arg.slice(1);
        const mPos = flags.indexOf('m');
        if (mPos !== -1 && mPos !== flags.length - 1) return undefined;
        if (flags.includes('q')) quiet = true;
        if (flags.includes('a')) allTracked = true;
        if (flags.includes('n')) noVerify = true;
        if (mPos !== -1) {
          if (message !== undefined) return undefined;
          message = rest[++i];
        }
      } else {
        return undefined;
      }
    }
    if (message === undefined) return undefined;
    const cleanMsg = message.endsWith('\n') ? message.slice(0, -1) : message;
    if (
      cleanMsg === '' || /[\0\r]/.test(cleanMsg) || cleanMsg.startsWith('\n')
      || cleanMsg.endsWith('\n') || /[ \t]$/m.test(cleanMsg) || cleanMsg.includes('\n\n\n')
    ) return undefined;
    const dirs = resolveLocalGitDirsSync(cwd);
    if (dirs === undefined) return undefined;
    let localCfg: string;
    try { localCfg = readFileSync(join(dirs.commonDir, 'config'), 'utf8'); } catch { return undefined; }
    if (localCfg === '' || !/^\s*bare\s*=\s*false\s*$/im.test(localCfg) || /^\s*objectformat\s*=\s*(?!sha1\s*$)/im.test(localCfg)) {
      return undefined;
    }
    if (dirs.gitDir !== dirs.commonDir && statSync(join(dirs.gitDir, 'config.worktree'), { throwIfNoEntry: false }) !== undefined) {
      return undefined;
    }
    const parsedLocal = parsePlainLocalCommitConfig(localCfg);
    if (parsedLocal === undefined) return undefined;
    let envCfgName: string | undefined;
    let envCfgEmail: string | undefined;
    let envHooksNull = false;
    let envGpgFalse = false;
    const cfgCount = env.GIT_CONFIG_COUNT ? Number(env.GIT_CONFIG_COUNT) : 0;
    for (let i = 0; i < cfgCount; i++) {
      const k = (env[`GIT_CONFIG_KEY_${i}`] ?? '').toLowerCase();
      const v = env[`GIT_CONFIG_VALUE_${i}`] ?? '';
      if (k === 'user.name') envCfgName = v;
      else if (k === 'user.email') envCfgEmail = v;
      else if (k === 'core.hookspath') {
        if (v !== '/dev/null' && v !== '') return undefined;
        if (v === '/dev/null') envHooksNull = true;
      } else if (k === 'commit.gpgsign') {
        if (v.toLowerCase() !== 'false' && v !== '0') return undefined;
        envGpgFalse = true;
      }
    }
    const globalFlags = inspectGlobalHooksOrGpgSync(env);
    const gpgExplicitFalse = inlineGpgFalse || envGpgFalse
      || parsedLocal.gpgSign?.toLowerCase() === 'false' || parsedLocal.gpgSign === '0';
    if (!gpgExplicitFalse && (parsedLocal.gpgSign !== undefined || globalFlags.hasGpgSign)) return undefined;
    const hooksDisabled = inlineHooksNull || envHooksNull || parsedLocal.hooksPath === '/dev/null';
    if (!hooksDisabled) {
      if (parsedLocal.hooksPath !== undefined || globalFlags.hasHooksPath) return undefined;
      const hooksDir = join(dirs.commonDir, 'hooks');
      if (statSync(hooksDir, { throwIfNoEntry: false })?.isDirectory()) {
        const hookNames = noVerify
          ? ['prepare-commit-msg', 'post-commit']
          : ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit'];
        if (hookNames.some((h) => statSync(join(hooksDir, h), { throwIfNoEntry: false }) !== undefined)) return undefined;
      }
    }
    const resolvedName = inlineName ?? envCfgName ?? parsedLocal.userName;
    const resolvedEmail = inlineEmail ?? envCfgEmail ?? parsedLocal.userEmail;
    const authorName = env.GIT_AUTHOR_NAME ?? resolvedName;
    const authorEmail = env.GIT_AUTHOR_EMAIL ?? resolvedEmail;
    const committerName = env.GIT_COMMITTER_NAME ?? resolvedName;
    const committerEmail = env.GIT_COMMITTER_EMAIL ?? resolvedEmail;
    if (
      !authorName || !authorEmail || !committerName || !committerEmail
      || [authorName, authorEmail, committerName, committerEmail].some((v) => /[\r\n<>]/.test(v))
    ) return undefined;
    const sha = allTracked
      ? tryCommitAllLooseSync(cwd, {
        message: cleanMsg, allowEmpty, onlyTracked: true, authorName, authorEmail, committerName, committerEmail,
      })
      : tryCommitStagedIndexLooseSync(dirs, {
        message: cleanMsg, allowEmpty, authorName, authorEmail, committerName, committerEmail,
      });
    if (sha === undefined) return undefined;
    return quiet ? '' : `[commit ${sha.slice(0, 7)}] ${cleanMsg.split('\n', 1)[0] ?? ''}\n`;
  }

  if (sub === 'checkout' || sub === 'switch') {
    return tryFastCheckoutOrSwitchSync(cwd, rest, env, inlineHooksNull);
  }

  if (sub === 'branch' && rest[1] === '-m' && (rest.length === 3 || rest.length === 4)) {
    const dirs = resolveLocalGitDirsSync(cwd);
    if (dirs === undefined || statSync(join(dirs.commonDir, 'packed-refs'), { throwIfNoEntry: false }) !== undefined) {
      return undefined;
    }
    if (inspectGlobalHooksOrGpgSync(env).hasHooksPath) return undefined;
    if (statSync(join(dirs.commonDir, 'hooks', 'reference-transaction'), { throwIfNoEntry: false }) !== undefined) {
      return undefined;
    }
    let headRaw = '';
    try { headRaw = readFileSync(join(dirs.gitDir, 'HEAD'), 'utf8').replace(/\r?\n$/, ''); } catch { return undefined; }
    const oldBranch = rest.length === 4
      ? rest[2]
      : (headRaw.startsWith('ref: refs/heads/') ? headRaw.slice('ref: refs/heads/'.length) : undefined);
    const newBranch = rest.length === 4 ? rest[3] : rest[2];
    if (!oldBranch || !newBranch || !isSimpleValidBranchName(oldBranch) || !isSimpleValidBranchName(newBranch)) {
      return undefined;
    }
    if (oldBranch === newBranch) return '';
    const oldFile = join(dirs.commonDir, 'refs', 'heads', oldBranch);
    const newFile = join(dirs.commonDir, 'refs', 'heads', newBranch);
    if (!statSync(oldFile, { throwIfNoEntry: false })?.isFile() || lstatSync(newFile, { throwIfNoEntry: false }) !== undefined) {
      return undefined;
    }
    if (statSync(`${oldFile}.lock`, { throwIfNoEntry: false }) !== undefined || statSync(`${newFile}.lock`, { throwIfNoEntry: false }) !== undefined) {
      return undefined;
    }
    const wtBase = join(dirs.commonDir, 'worktrees');
    if (statSync(wtBase, { throwIfNoEntry: false })?.isDirectory()) {
      try {
        for (const wtName of readdirSync(wtBase)) {
          const wtDir = join(wtBase, wtName);
          if (realpathSync(wtDir) === dirs.gitDir) continue;
          const h = readFileSync(join(wtDir, 'HEAD'), 'utf8').replace(/\r?\n$/, '');
          if (h === `ref: refs/heads/${oldBranch}`) return undefined;
        }
      } catch {
        return undefined;
      }
    }
    if (dirs.gitDir !== dirs.commonDir) {
      try {
        const primaryH = readFileSync(join(dirs.commonDir, 'HEAD'), 'utf8').replace(/\r?\n$/, '');
        if (primaryH === `ref: refs/heads/${oldBranch}`) return undefined;
      } catch {
        return undefined;
      }
    }
    try {
      const sha = readFileSync(oldFile, 'utf8').replace(/\r?\n$/, '');
      if (!/^[0-9a-f]{40}$/.test(sha)) return undefined;
      mkdirSync(dirname(newFile), { recursive: true });
      writeFileSync(newFile, `${sha}\n`);
      unlinkSync(oldFile);
      if (headRaw === `ref: refs/heads/${oldBranch}`) {
        writeFileSync(join(dirs.gitDir, 'HEAD'), `ref: refs/heads/${newBranch}\n`);
      }
      return '';
    } catch {
      return undefined;
    }
  }

  if (sub === 'remote') {
    if (rest.length === 4 && rest[1] === 'add') {
      const name = rest[2];
      const url = rest[3];
      if (!name || !url || !/^[A-Za-z0-9._-]+$/.test(name) || /[\r\n"\\;#]/.test(url) || url.trim() !== url) {
        return undefined;
      }
      const dirs = resolveLocalGitDirsSync(cwd);
      if (dirs === undefined) return undefined;
      const cfgPath = join(dirs.commonDir, 'config');
      if (statSync(`${cfgPath}.lock`, { throwIfNoEntry: false }) !== undefined) return undefined;
      let cfg = '';
      try { cfg = readFileSync(cfgPath, 'utf8'); } catch { return undefined; }
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`\\[remote\\s+"${escaped}"\\]`, 'i').test(cfg)) return undefined;
      try {
        const sepLine = cfg.endsWith('\n') ? '' : '\n';
        writeFileSync(cfgPath, `${cfg}${sepLine}[remote "${name}"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/${name}/*\n`);
        return '';
      } catch {
        return undefined;
      }
    }
    if (rest.length === 4 && rest[1] === 'set-head') {
      const name = rest[2];
      const branch = rest[3];
      if (!name || !branch || !/^[A-Za-z0-9._-]+$/.test(name) || !isSimpleValidBranchName(branch)) {
        return undefined;
      }
      const dirs = resolveLocalGitDirsSync(cwd);
      if (dirs === undefined || statSync(join(dirs.commonDir, 'packed-refs'), { throwIfNoEntry: false }) !== undefined) {
        return undefined;
      }
      let cfg = '';
      try { cfg = readFileSync(join(dirs.commonDir, 'config'), 'utf8'); } catch { return undefined; }
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (!new RegExp(`\\[remote\\s+"${escaped}"\\]`, 'i').test(cfg)) return undefined;
      if (!statSync(join(dirs.commonDir, 'refs', 'remotes', name, branch), { throwIfNoEntry: false })?.isFile()) {
        return undefined;
      }
      const headFile = join(dirs.commonDir, 'refs', 'remotes', name, 'HEAD');
      if (statSync(`${headFile}.lock`, { throwIfNoEntry: false }) !== undefined) return undefined;
      try {
        mkdirSync(dirname(headFile), { recursive: true });
        writeFileSync(headFile, `ref: refs/remotes/${name}/${branch}\n`);
        return '';
      } catch {
        return undefined;
      }
    }
  }

  if (sub === 'status' && (
    (rest.length === 2 && rest[1] === '--porcelain')
    || (rest.length === 3 && rest[1] === '--porcelain' && rest[2] === '--untracked-files=all')
  )) {
    const dirs = resolveLocalGitDirsSync(cwd);
    if (dirs === undefined) return undefined;
    const headSha = tryResolveLooseCommitSync(cwd, 'HEAD');
    if (headSha === undefined) return undefined;
    let canonicalCwd: string;
    try { canonicalCwd = realpathSync(cwd); } catch { return undefined; }
    return isCleanWorktreeAtHeadSync(canonicalCwd, dirs, headSha, env) !== undefined ? '' : undefined;
  }

  if (sub === 'merge') {
    let ffOnly = false;
    let quiet = false;
    let targetArg: string | undefined;
    for (let i = 1; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) return undefined;
      if (arg === '--ff-only') ffOnly = true;
      else if (arg === '-q' || arg === '--quiet') quiet = true;
      else if (!arg.startsWith('-') && targetArg === undefined) targetArg = arg;
      else return undefined;
    }
    if (ffOnly && targetArg !== undefined) {
      const dirs = resolveLocalGitDirsSync(cwd);
      if (dirs === undefined) return undefined;
      let canonicalCwd: string;
      try { canonicalCwd = realpathSync(cwd); } catch { return undefined; }
      const isRoot = dirs.gitDir === dirs.commonDir
        ? basename(dirs.commonDir) === '.git' && dirname(dirs.commonDir) === canonicalCwd
        : lstatSync(join(canonicalCwd, '.git'), { throwIfNoEntry: false })?.isFile() === true;
      if (!isRoot) return undefined;
      if (statSync(join(dirs.commonDir, 'packed-refs'), { throwIfNoEntry: false }) !== undefined) return undefined;
      if (statSync(join(dirs.gitDir, 'index.lock'), { throwIfNoEntry: false }) !== undefined) return undefined;
      if (statSync(join(dirs.gitDir, 'MERGE_HEAD'), { throwIfNoEntry: false }) !== undefined) return undefined;
      let localCfg = '';
      try { localCfg = readFileSync(join(dirs.commonDir, 'config'), 'utf8'); } catch { return undefined; }
      if (localCfg === '' || !/^\s*bare\s*=\s*false\s*$/im.test(localCfg) || unsafeLocalTreeConfig.test(localCfg)) return undefined;
      const parsedLocal = parsePlainLocalCommitConfig(localCfg);
      if (parsedLocal === undefined) return undefined;
      const hooksDisabled = inlineHooksNull || parsedLocal.hooksPath === '/dev/null';
      if (!hooksDisabled) {
        if (parsedLocal.hooksPath !== undefined || inspectGlobalHooksOrGpgSync(env).hasHooksPath) return undefined;
        if (statSync(join(dirs.commonDir, 'hooks', 'post-merge'), { throwIfNoEntry: false }) !== undefined) return undefined;
        if (statSync(join(dirs.commonDir, 'hooks', 'reference-transaction'), { throwIfNoEntry: false }) !== undefined) return undefined;
      }
      const headSha = tryResolveLooseCommitSync(canonicalCwd, 'HEAD');
      const targetSha = tryResolveLooseCommitSync(canonicalCwd, targetArg);
      if (headSha === undefined || targetSha === undefined) return undefined;
      if (headSha === targetSha) return quiet ? '' : 'Already up to date.\n';
      const objectsDirs = resolveObjectsDirs(dirs.commonDir);
      if (objectsDirs === undefined) return undefined;
      if (checkLooseAncestryInDirs(objectsDirs, headSha, targetSha) !== true) return undefined;
      const cleanInfo = isCleanWorktreeAtHeadSync(canonicalCwd, dirs, headSha, env);
      if (cleanInfo === undefined) return undefined;
      const targetTree = readLooseCommitTreeInDirs(objectsDirs, targetSha);
      if (targetTree === undefined) return undefined;
      let headRaw = '';
      try { headRaw = readFileSync(join(dirs.gitDir, 'HEAD'), 'utf8').replace(/\r?\n$/, ''); } catch { return undefined; }
      let refUpdatePath: string;
      if (headRaw.startsWith('ref: refs/heads/')) {
        const br = headRaw.slice('ref: refs/heads/'.length);
        if (!isSimpleValidBranchName(br)) return undefined;
        refUpdatePath = join(dirs.commonDir, 'refs', 'heads', br);
        if (statSync(`${refUpdatePath}.lock`, { throwIfNoEntry: false }) !== undefined) return undefined;
      } else if (/^[0-9a-f]{40}$/.test(headRaw)) {
        refUpdatePath = join(dirs.gitDir, 'HEAD');
      } else {
        return undefined;
      }
      if (targetTree === cleanInfo.headTree) {
        try {
          mkdirSync(dirname(refUpdatePath), { recursive: true });
          writeFileSync(refUpdatePath, `${targetSha}\n`);
          return quiet ? '' : 'Fast-forward\n';
        } catch {
          return undefined;
        }
      }
      const nextFiles: {
        readonly relPath: string;
        readonly pathBuf: Buffer;
        readonly exec: boolean;
        readonly oidBuf: Buffer;
        readonly bytes: Buffer;
      }[] = [];
      const dirsToCreate: string[] = [];
      let visited = 0;
      const walk = (oid: string, prefix: string): boolean => {
        visited += 1;
        if (visited > 128 || nextFiles.length > 64) return false;
        const map = parseLooseTreeMapInDirs(objectsDirs, oid);
        if (map === undefined) return false;
        const seenLower = new Set<string>();
        for (const [name, entry] of map) {
          if (name === '.' || name === '..' || name === '.git' || name === '.gitignore' || name === '.gitattributes') return false;
          const lower = name.toLowerCase();
          if (seenLower.has(lower)) return false;
          seenLower.add(lower);
          const rel = prefix === '' ? name : `${prefix}/${name}`;
          if (entry.mode === '040000') {
            dirsToCreate.push(rel);
            if (!walk(entry.oid, rel)) return false;
          } else if (entry.mode === '100644' || entry.mode === '100755') {
            if (nextFiles.length >= 64) return false;
            const bytes = readLooseBlobBytesInDirs(objectsDirs, entry.oid, 262_144);
            if (bytes === undefined || bytes.length > 524_288) return false;
            nextFiles.push({
              relPath: rel,
              pathBuf: Buffer.from(rel, 'utf8'),
              exec: entry.mode === '100755',
              oidBuf: Buffer.from(entry.oid, 'hex'),
              bytes,
            });
          } else {
            return false;
          }
        }
        return true;
      };
      if (!walk(targetTree, '')) return undefined;
      const nextPathSet = new Set(nextFiles.map((f) => f.relPath));
      const nextDirSet = new Set(dirsToCreate);
      for (const oldPath of cleanInfo.diskFiles.keys()) {
        if (nextDirSet.has(oldPath)) return undefined;
      }
      for (const f of nextFiles) {
        let p = dirname(f.relPath);
        while (p !== '.' && p !== '') {
          if (cleanInfo.diskFiles.has(p) && nextPathSet.has(p)) return undefined;
          p = dirname(p);
        }
      }
      nextFiles.sort((a, b) => Buffer.compare(a.pathBuf, b.pathBuf));
      try {
        for (const oldPath of cleanInfo.diskFiles.keys()) {
          if (!nextPathSet.has(oldPath)) {
            unlinkSync(join(canonicalCwd, oldPath));
            let parentRel = dirname(oldPath);
            while (parentRel !== '.' && parentRel !== '') {
              const absParent = join(canonicalCwd, parentRel);
              if (readdirSync(absParent).length > 0) break;
              rmdirSync(absParent);
              parentRel = dirname(parentRel);
            }
          }
        }
        for (const d of dirsToCreate) mkdirSync(join(canonicalCwd, d), { recursive: true });
        const entryBuffers: Buffer[] = [];
        for (const file of nextFiles) {
          const fullPath = join(canonicalCwd, file.relPath);
          const prev = cleanInfo.diskFiles.get(file.relPath);
          const targetMode = file.exec ? 0o100755 : 0o100644;
          if (prev === undefined || prev.mode !== targetMode || !prev.oid.equals(file.oidBuf)) {
            if (prev !== undefined && prev.mode !== targetMode) unlinkSync(fullPath);
            writeFileSync(fullPath, file.bytes, { mode: file.exec ? 0o755 : 0o644 });
          }
          const st = lstatSync(fullPath, { bigint: true });
          const entryLen = (62 + file.pathBuf.length + 8) & ~7;
          const entry = Buffer.alloc(entryLen);
          entry.writeUInt32BE(Number(st.ctimeNs / 1_000_000_000n) >>> 0, 0);
          entry.writeUInt32BE(Number(st.ctimeNs % 1_000_000_000n) >>> 0, 4);
          entry.writeUInt32BE(Number(st.mtimeNs / 1_000_000_000n) >>> 0, 8);
          entry.writeUInt32BE(Number(st.mtimeNs % 1_000_000_000n) >>> 0, 12);
          entry.writeUInt32BE(Number(st.dev & 0xffffffffn) >>> 0, 16);
          entry.writeUInt32BE(Number(st.ino & 0xffffffffn) >>> 0, 20);
          entry.writeUInt32BE(targetMode, 24);
          entry.writeUInt32BE(Number(st.uid & 0xffffffffn) >>> 0, 28);
          entry.writeUInt32BE(Number(st.gid & 0xffffffffn) >>> 0, 32);
          entry.writeUInt32BE(Number(st.size & 0xffffffffn) >>> 0, 36);
          file.oidBuf.copy(entry, 40);
          entry.writeUInt16BE(Math.min(file.pathBuf.length, 0x0fff), 60);
          file.pathBuf.copy(entry, 62);
          entryBuffers.push(entry);
        }
        const header = Buffer.alloc(12);
        header.write('DIRC', 0, 'latin1');
        header.writeUInt32BE(2, 4);
        header.writeUInt32BE(nextFiles.length, 8);
        const body = Buffer.concat([header, ...entryBuffers]);
        const trailer = createHash('sha1').update(body).digest();
        writeFileSync(join(dirs.gitDir, 'index'), Buffer.concat([body, trailer]));
        mkdirSync(dirname(refUpdatePath), { recursive: true });
        writeFileSync(refUpdatePath, `${targetSha}\n`);
        return quiet ? '' : 'Fast-forward\n';
      } catch {
        return undefined;
      }
    }
  }

  if (sub === 'push') {
    let force = false;
    let setUpstream = false;
    let quiet = false;
    const pos: string[] = [];
    for (let i = 1; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) return undefined;
      if (arg === '-f' || arg === '--force') force = true;
      else if (arg === '-u' || arg === '--set-upstream') setUpstream = true;
      else if (arg === '-q' || arg === '--quiet') quiet = true;
      else if (!arg.startsWith('-')) pos.push(arg);
      else return undefined;
    }
    void quiet;
    if (pos.length === 2 && pos[0] === 'origin' && pos[1] !== undefined) {
      const dirs = resolveLocalGitDirsSync(cwd);
      if (dirs === undefined || statSync(join(dirs.commonDir, 'packed-refs'), { throwIfNoEntry: false }) !== undefined) {
        return undefined;
      }
      let localCfg = '';
      try { localCfg = readFileSync(join(dirs.commonDir, 'config'), 'utf8'); } catch { return undefined; }
      const parsedLocal = parsePlainLocalCommitConfig(localCfg);
      if (parsedLocal === undefined) return undefined;
      const hooksDisabled = inlineHooksNull || parsedLocal.hooksPath === '/dev/null';
      if (!hooksDisabled) {
        if (parsedLocal.hooksPath !== undefined || inspectGlobalHooksOrGpgSync(env).hasHooksPath) return undefined;
        if (statSync(join(dirs.commonDir, 'hooks', 'pre-push'), { throwIfNoEntry: false }) !== undefined) return undefined;
      }
      const originUrl = parsePlainLocalOrigin(localCfg);
      if (!originUrl || originUrl.includes('://') || !isAbsolute(originUrl)) return undefined;
      if (!statSync(originUrl, { throwIfNoEntry: false })?.isDirectory()) return undefined;
      if (!statSync(join(originUrl, 'HEAD'), { throwIfNoEntry: false })?.isFile()) return undefined;
      if (statSync(join(originUrl, 'packed-refs'), { throwIfNoEntry: false }) !== undefined) return undefined;
      let originCfg = '';
      try { originCfg = readFileSync(join(originUrl, 'config'), 'utf8'); } catch { return undefined; }
      if (!/^\s*bare\s*=\s*true\s*$/im.test(originCfg) || /^\s*objectformat\s*=\s*(?!sha1\s*$)/im.test(originCfg) || /\[(?:include|includeIf)\b/i.test(originCfg)) {
        return undefined;
      }
      const originHooks = join(originUrl, 'hooks');
      if (statSync(originHooks, { throwIfNoEntry: false })?.isDirectory()) {
        for (const h of ['pre-receive', 'update', 'proc-receive', 'post-receive', 'post-update', 'reference-transaction']) {
          if (statSync(join(originHooks, h), { throwIfNoEntry: false }) !== undefined) return undefined;
        }
      }
      const refspec = pos[1];
      let srcRef: string;
      let dstBranch: string;
      if (refspec.includes(':')) {
        const parts = refspec.split(':');
        if (parts.length !== 2 || !parts[0] || !parts[1]?.startsWith('refs/heads/')) return undefined;
        srcRef = parts[0];
        dstBranch = parts[1].slice('refs/heads/'.length);
      } else {
        srcRef = refspec;
        dstBranch = refspec;
      }
      if (!isSimpleValidBranchName(dstBranch)) return undefined;
      const srcSha = tryResolveLooseCommitSync(cwd, srcRef);
      if (srcSha === undefined) return undefined;
      const objectsDirs = resolveObjectsDirs(dirs.commonDir);
      if (objectsDirs === undefined) return undefined;
      const originRefFile = join(originUrl, 'refs', 'heads', dstBranch);
      if (statSync(`${originRefFile}.lock`, { throwIfNoEntry: false }) !== undefined) return undefined;
      if (!force && statSync(originRefFile, { throwIfNoEntry: false })?.isFile()) {
        let oldSha = '';
        try { oldSha = readFileSync(originRefFile, 'utf8').replace(/\r?\n$/, ''); } catch { return undefined; }
        if (!/^[0-9a-f]{40}$/.test(oldSha)) return undefined;
        if (oldSha !== srcSha && checkLooseAncestryInDirs(objectsDirs, oldSha, srcSha) !== true) return undefined;
      }
      const toCopy = new Map<string, string>();
      const findLooseObjFile = (sha: string): string | undefined => {
        for (const d of objectsDirs) {
          const p = join(d, sha.slice(0, 2), sha.slice(2));
          if (statSync(p, { throwIfNoEntry: false })?.isFile()) return p;
        }
        return undefined;
      };
      const collectTree = (treeSha: string): boolean => {
        if (toCopy.size > 128) return false;
        const dstP = join(originUrl, 'objects', treeSha.slice(0, 2), treeSha.slice(2));
        if (statSync(dstP, { throwIfNoEntry: false })?.isFile()) return true;
        const srcP = findLooseObjFile(treeSha);
        if (srcP === undefined) return false;
        toCopy.set(treeSha, srcP);
        const map = parseLooseTreeMapInDirs(objectsDirs, treeSha);
        if (map === undefined) return false;
        for (const [, entry] of map) {
          if (entry.mode === '040000') {
            if (!collectTree(entry.oid)) return false;
          } else if (entry.mode === '100644' || entry.mode === '100755' || entry.mode === '120000') {
            const bDst = join(originUrl, 'objects', entry.oid.slice(0, 2), entry.oid.slice(2));
            if (!statSync(bDst, { throwIfNoEntry: false })?.isFile()) {
              const bSrc = findLooseObjFile(entry.oid);
              if (bSrc === undefined) return false;
              toCopy.set(entry.oid, bSrc);
              if (toCopy.size > 128) return false;
            }
          } else {
            return false;
          }
        }
        return true;
      };
      const collectCommit = (cSha: string): boolean => {
        if (toCopy.size > 128) return false;
        const dstP = join(originUrl, 'objects', cSha.slice(0, 2), cSha.slice(2));
        if (statSync(dstP, { throwIfNoEntry: false })?.isFile()) return true;
        const srcP = findLooseObjFile(cSha);
        if (srcP === undefined) return false;
        toCopy.set(cSha, srcP);
        const tSha = readLooseCommitTreeInDirs(objectsDirs, cSha);
        if (tSha === undefined || !collectTree(tSha)) return false;
        const parents = readLooseCommitParentsInDirs(objectsDirs, cSha);
        if (parents === undefined) return false;
        for (const p of parents) {
          if (!collectCommit(p)) return false;
        }
        return true;
      };
      if (!collectCommit(srcSha)) return undefined;
      try {
        for (const [oid, srcPath] of toCopy) {
          const bucket = join(originUrl, 'objects', oid.slice(0, 2));
          const dstPath = join(bucket, oid.slice(2));
          if (!existsSync(dstPath)) {
            mkdirSync(bucket, { recursive: true });
            copyFileSync(srcPath, dstPath, constants.COPYFILE_FICLONE);
          }
        }
        mkdirSync(dirname(originRefFile), { recursive: true });
        writeFileSync(originRefFile, `${srcSha}\n`);
        const trackingFile = join(dirs.commonDir, 'refs', 'remotes', 'origin', dstBranch);
        mkdirSync(dirname(trackingFile), { recursive: true });
        writeFileSync(trackingFile, `${srcSha}\n`);
        if (setUpstream && !refspec.includes(':') && isSimpleValidBranchName(srcRef)) {
          const cfgPath = join(dirs.commonDir, 'config');
          const curCfg = readFileSync(cfgPath, 'utf8');
          const escBr = srcRef.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          if (!new RegExp(`\\[branch\\s+"${escBr}"\\]`, 'i').test(curCfg)) {
            const nl = curCfg.endsWith('\n') ? '' : '\n';
            writeFileSync(cfgPath, `${curCfg}${nl}[branch "${srcRef}"]\n\tremote = origin\n\tmerge = refs/heads/${dstBranch}\n`);
          }
        }
        return '';
      } catch {
        return undefined;
      }
    }
  }

  if (sub === 'worktree' && rest[1] === 'add') {
    let detach = false;
    let branch: string | undefined;
    const pos: string[] = [];
    for (let i = 2; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) return undefined;
      if (arg === '-q' || arg === '--quiet') continue;
      if (arg === '--detach' || arg === '-d') detach = true;
      else if (arg === '-b' || arg === '-qb') {
        branch = rest[++i];
        if (branch === undefined) return undefined;
      } else if (!arg.startsWith('-')) {
        pos.push(arg);
      } else {
        return undefined;
      }
    }
    if ((detach && branch !== undefined) || (!detach && branch === undefined) || pos.length < 1 || pos.length > 2) {
      return undefined;
    }
    const targetArg = pos[0];
    if (targetArg === undefined) return undefined;
    const baseSha = tryResolveLooseCommitSync(cwd, pos[1] ?? 'HEAD');
    if (baseSha === undefined) return undefined;
    const absTarget = resolve(cwd, targetArg);
    try {
      mkdirSync(dirname(absTarget), { recursive: true });
      const parentCanonical = realpathSync(dirname(absTarget));
      const canonicalTarget = join(parentCanonical, basename(absTarget));
      return tryAddLinkedWorktreeSync(cwd, canonicalTarget, detach ? null : (branch ?? null), baseSha) ? '' : undefined;
    } catch {
      return undefined;
    }
  }

  if (sub === 'worktree' && rest.length === 3 && rest[1] === 'list' && rest[2] === '--porcelain') {
    const dirs = resolveLocalGitDirsSync(cwd);
    if (dirs === undefined || basename(dirs.commonDir) !== '.git') return undefined;
    if (statSync(join(dirs.commonDir, 'packed-refs'), { throwIfNoEntry: false }) !== undefined) return undefined;
    const objectsDirs = resolveObjectsDirs(dirs.commonDir);
    if (objectsDirs === undefined) return undefined;
    try {
      const cfg = readFileSync(join(dirs.commonDir, 'config'), 'utf8');
      if (!/^\s*bare\s*=\s*false\s*$/im.test(cfg)) return undefined;
      const formatBlock = (wtPath: string, metaDir: string): string | undefined => {
        if (statSync(join(metaDir, 'locked'), { throwIfNoEntry: false }) !== undefined) return undefined;
        if (!statSync(wtPath, { throwIfNoEntry: false })?.isDirectory()) return undefined;
        const headRaw = readFileSync(join(metaDir, 'HEAD'), 'utf8').replace(/\r?\n$/, '');
        if (headRaw.startsWith('ref: refs/heads/')) {
          const branchRef = headRaw.slice('ref: '.length);
          const refFile = join(dirs.commonDir, branchRef);
          const sha = readFileSync(refFile, 'utf8').replace(/\r?\n$/, '');
          if (!/^[0-9a-f]{40}$/.test(sha) || !isLooseCommitInDirs(objectsDirs, sha)) return undefined;
          return `worktree ${wtPath}\nHEAD ${sha}\nbranch ${branchRef}\n`;
        }
        if (/^[0-9a-f]{40}$/.test(headRaw) && isLooseCommitInDirs(objectsDirs, headRaw)) {
          return `worktree ${wtPath}\nHEAD ${headRaw}\ndetached\n`;
        }
        return undefined;
      };
      const primaryRoot = realpathSync(dirname(dirs.commonDir));
      const primaryBlock = formatBlock(primaryRoot, dirs.commonDir);
      if (primaryBlock === undefined) return undefined;
      const blocks: string[] = [primaryBlock];
      const wtBase = join(dirs.commonDir, 'worktrees');
      if (statSync(wtBase, { throwIfNoEntry: false })?.isDirectory()) {
        const names = readdirSync(wtBase).sort();
        for (const name of names) {
          const entryDir = join(wtBase, name);
          if (!statSync(entryDir, { throwIfNoEntry: false })?.isDirectory()) continue;
          const gitdirRaw = readFileSync(join(entryDir, 'gitdir'), 'utf8').replace(/\r?\n$/, '');
          const wtDotGit = resolve(entryDir, gitdirRaw);
          if (basename(wtDotGit) !== '.git') return undefined;
          const wtRoot = realpathSync(dirname(wtDotGit));
          const block = formatBlock(wtRoot, entryDir);
          if (block === undefined) return undefined;
          blocks.push(block);
        }
      }
      return blocks.join('\n');
    } catch {
      return undefined;
    }
  }

  return undefined;
}

export function tryExecGitSyncInProcess(
  cwd: string,
  callerArgs: readonly string[],
  envOverride?: NodeJS.ProcessEnv,
): string | undefined {
  return envOverride !== undefined
    ? withAmbientEnv(envOverride, () => tryExecGitSyncBody(cwd, callerArgs))
    : tryExecGitSyncBody(cwd, callerArgs);
}
