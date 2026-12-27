import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, closeSync, constants, copyFileSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeFileSync, type BigIntStats, type Stats } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { deflateSync, inflateSync } from 'node:zlib';
import type { ChangedScope, LineRange } from '../types.js';
import { resolveGitCommonDirectory } from './git-common-dir.js';
import { ambientEnv, pathCandidates, withAmbientEnv, withoutReceiptSigningKeys } from './signing-env.js';

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd, env: withoutReceiptSigningKeys(ambientEnv()), maxBuffer: 64 * 1024 * 1024,
    });
    return stdout;
  } finally {
    if (!isReadOnlyGitCall(args)) clearSyncTurnGitCache();
  }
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

export interface ExecGitOptions {
  readonly runner?: (cwd: string, args: readonly string[]) => Promise<string>;
  readonly sleep?: (ms: number) => Promise<void>;
}

async function readsUnfinishedCommondir(
  cwd: string,
  stderr: string,
  runner: (cwd: string, args: readonly string[]) => Promise<string> = runGit,
): Promise<boolean> {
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
    const root = inCommonDirectory ? await (commonDirectory ??= resolveGitCommonDirectory(cwd, runner)) : cwd;
    const relativePath = inCommonDirectory ? path.slice('.git/'.length) : path;
    if (root !== undefined && await isDirectory(resolve(root, dirname(relativePath)))) return true;
  }
  return false;
}

async function isUnfinishedWorktreeRead(
  cwd: string,
  error: unknown,
  runner: (cwd: string, args: readonly string[]) => Promise<string> = runGit,
): Promise<boolean> {
  return error instanceof Error && 'code' in error && error.code === 128
    && 'stderr' in error && typeof error.stderr === 'string'
    && (readsMissingWorktreeLock(error.stderr) || await readsUnfinishedCommondir(cwd, error.stderr, runner));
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
  if (key === 'core.precomposeunicode') return val.toLowerCase() === 'false' || val.toLowerCase() === 'true';
  if (key === 'submodule.recurse' || key === 'gc.autodetach' || key === 'maintenance.auto') {
    return val.toLowerCase() === 'false' || val === '0';
  }
  if (key === 'gc.auto') return val === '0';
  return false;
}

export function plainNameLines(names: readonly string[]): string | undefined {
  return names.some((name) => /[^ -~]|["\\]/.test(name)) ? undefined : names.map((name) => `${name}\n`).join('');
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
        let canonical: string | undefined;
        if (dirs !== undefined) {
          try { canonical = realpathSync(cwd); } catch {}
        }
        if (dirs !== undefined && canonical === cwd) {
          return dirs.commonDir === join(cwd, '.git') ? '.git\n' : `${dirs.commonDir}\n`;
        }
        return undefined;
      }
      if (args[1] === '--git-dir') {
        const dirs = await resolveLocalGitDirs(cwd);
        let canonical: string | undefined;
        if (dirs !== undefined) {
          try { canonical = realpathSync(cwd); } catch {}
        }
        if (dirs !== undefined && canonical === cwd) {
          return dirs.gitDir === join(cwd, '.git') ? '.git\n' : `${dirs.gitDir}\n`;
        }
        return undefined;
      }
      if (args[1] === '--show-toplevel') {
        const dirs = await resolveLocalGitDirs(cwd);
        let canonical: string | undefined;
        if (dirs !== undefined) {
          try { canonical = realpathSync(cwd); } catch {}
        }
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
    if (
      (args.length === 5 && args[1] === '--verify' && args[2] === '--quiet' && args[3] === '--symbolic-full-name' && args[4] !== undefined)
      || (args.length === 6 && args[1] === '--verify' && args[2] === '--quiet' && args[3] === '--symbolic-full-name' && args[4] === '--end-of-options' && args[5] !== undefined)
    ) {
      const symTarget = args[args.length - 1];
      const dirs = resolveLocalGitDirsSync(cwd);
      if (symTarget !== undefined && dirs !== undefined) {
        if (symTarget === 'HEAD' || symTarget === '@') {
          const sym = await tryResolveSymbolicRef(cwd, 'HEAD');
          if (typeof sym === 'string') {
            const sha = await tryResolveLooseCommit(cwd, sym);
            if (typeof sha === 'string') return `${sym}\n`;
            if (sha === null) throw Object.assign(new Error(`Command failed: git ${args.join(' ')}`), { code: 1, stdout: '', stderr: '' });
          } else if (sym === null) {
            const sha = await tryResolveLooseCommit(cwd, 'HEAD');
            if (typeof sha === 'string') return 'HEAD\n';
            if (sha === null) throw Object.assign(new Error(`Command failed: git ${args.join(' ')}`), { code: 1, stdout: '', stderr: '' });
          }
          return undefined;
        }
        if (
          /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(symTarget)
          && !hasPackedRefsTurnSync(dirs.commonDir)
          && statSync(join(dirs.commonDir, 'refs', 'heads', symTarget), { throwIfNoEntry: false }) === undefined
          && statSync(join(dirs.commonDir, 'refs', 'tags', symTarget), { throwIfNoEntry: false }) === undefined
          && statSync(join(dirs.commonDir, 'refs', 'remotes', symTarget), { throwIfNoEntry: false }) === undefined
        ) {
          const sha = await tryResolveLooseCommit(cwd, symTarget);
          if (typeof sha === 'string') return '';
          if (sha === null) throw Object.assign(new Error(`Command failed: git ${args.join(' ')}`), { code: 1, stdout: '', stderr: '' });
        }
      }
      return undefined;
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
        if (commitSha === null && args[1] === '--verify') {
          const quiet = args[2] === '--quiet';
          throw Object.assign(new Error(`Command failed: git ${args.join(' ')}`), {
            code: quiet ? 1 : 128,
            stdout: '',
            stderr: quiet ? '' : 'fatal: Needed a single revision\n',
          });
        }
      }
    }
    return undefined;
  }
  if (sub === 'config' && args.length === 4 && args[1] === '--type=bool' && args[2] === '--get' && args[3] === 'core.precomposeunicode') {
    const dirs = resolveLocalGitDirsSync(cwd);
    if (dirs !== undefined) {
      try {
        const cfg = readFileSync(join(dirs.commonDir, 'config'), 'utf8');
        if (!/\[(?:include|includeIf)\b/i.test(cfg)) {
          let inCore = false;
          let val: string | undefined;
          for (const rawLine of cfg.split(/\r?\n/)) {
            const t = rawLine.trim();
            if (t === '' || t.startsWith('#') || t.startsWith(';')) continue;
            const sec = /^\[([^\]]+)\]$/.exec(t);
            if (sec?.[1] !== undefined) { inCore = /^core$/i.test(sec[1].trim()); continue; }
            if (inCore) {
              const kv = /^precomposeunicode\s*=\s*(true|false)$/i.exec(t);
              if (kv?.[1] !== undefined) val = kv[1].toLowerCase();
            }
          }
          if (val !== undefined) return `${val}\n`;
        }
      } catch {}
    }
    return undefined;
  }
  if (sub === 'config' && args.length === 3 && args[1] === '--get' && args[2] === 'remote.origin.url') {
    const url = readRemoteOriginUrlSync(cwd);
    return url !== undefined && url !== '' ? `${url}\n` : undefined;
  }
  if (sub === 'config' && args.length === 3 && args[1] === '--get-all' && args[2] === 'remote.origin.url') {
    const env = ambientEnv();
    if (!hasGitEnvOverride() && hasBenignGitConfigEnv(env) && isSystemConfigDisabled(env)) {
      const dirs = resolveLocalGitDirsSync(cwd);
      if (dirs !== undefined && (dirs.gitDir === dirs.commonDir || statSync(join(dirs.gitDir, 'config.worktree'), { throwIfNoEntry: false }) === undefined)) {
        const home = env.HOME ?? homedir();
        const globalPaths = env.GIT_CONFIG_GLOBAL !== undefined
          ? (env.GIT_CONFIG_GLOBAL === '/dev/null' || env.GIT_CONFIG_GLOBAL === '' ? [] : [env.GIT_CONFIG_GLOBAL])
          : [join(home, '.gitconfig'), join(env.XDG_CONFIG_HOME ?? join(home, '.config'), 'git', 'config')];
        let globalClean = true;
        for (const gp of globalPaths) {
          if (statSync(gp, { throwIfNoEntry: false }) !== undefined) {
            try {
              const g = readFileSync(gp, 'utf8');
              if (/\[(?:include|includeIf|url|remote)\b/i.test(g)) globalClean = false;
            } catch { globalClean = false; }
          }
        }
        if (globalClean) {
          try {
            const localCfg = readFileSync(join(dirs.commonDir, 'config'), 'utf8');
            if (!/\[(?:include|includeIf|url)\b/i.test(localCfg)) {
              const urls: string[] = [];
              let inOrigin = false;
              let unsafe = false;
              for (const rawLine of localCfg.split(/\r?\n/)) {
                const t = rawLine.trim();
                if (t === '' || t.startsWith('#') || t.startsWith(';')) continue;
                if (t.startsWith('[')) {
                  const match = classifyOriginSection(t);
                  if (match === undefined) return undefined;
                  inOrigin = match;
                  continue;
                }
                if (inOrigin) {
                  const kv = /^url\s*=\s*(.+)$/i.exec(t);
                  if (kv?.[1] !== undefined) {
                    const val = kv[1].trim();
                    if (/["\\;#]/.test(val) || val === '') { unsafe = true; break; }
                    urls.push(val);
                  }
                }
              }
              if (!unsafe) {
                if (urls.length === 0) {
                  throw Object.assign(new Error(`Command failed: git ${args.join(' ')}`), {
                    code: 1, stdout: '', stderr: '',
                  });
                }
                return `${urls.join('\n')}\n`;
              }
            }
          } catch (e) {
            if (e instanceof Error && 'code' in e && e.code === 1) throw e;
          }
        }
      }
    }
    return undefined;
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
    if (sym === null) {
      const quiet = args[1] === '--quiet';
      throw Object.assign(new Error(`Command failed: git ${args.join(' ')}`), {
        code: 1,
        stdout: '',
        stderr: quiet ? '' : 'fatal: ref HEAD is not a symbolic ref\n',
      });
    }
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
        || flag === '--untracked-files=all' || flag === '-uall' || flag === '-u'
        || flag === '--no-renames' || flag === '--ignore-submodules=none'
      ))
    ) {
      if (restFlags.includes('-z')) {
        const untrackedAll = restFlags.includes('--untracked-files=all') || restFlags.includes('-uall');
        const fastPorcelain = await tryStatusPorcelainZInProcess(cwd, 'v1', untrackedAll);
        if (fastPorcelain !== undefined) return fastPorcelain;
      } else if (hasBenignGitConfigEnv()) {
        const fastPorcelain = tryStatusPorcelainV1SimpleSync(cwd, false);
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
    if (hasBenignGitConfigEnv()) {
      const mbRes = tryExecMergeBaseSync(cwd, args.slice(1));
      if (mbRes !== undefined) {
        if (mbRes.exitCode === 0) return mbRes.stdout;
        throw Object.assign(new Error(`Command failed: git ${args.join(' ')}`), {
          code: mbRes.exitCode,
          stdout: mbRes.stdout,
          stderr: mbRes.stderr,
        });
      }
    }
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
        if (ok === false) {
          throw Object.assign(new Error(`Command failed: git ${args.join(' ')}`), {
            code: 1,
            stdout: '',
            stderr: '',
          });
        }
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
    sub === 'ls-files' && args.includes('--others')
    && callerArgs.slice(0, startIdx).some((arg) => /^core\.precomposeunicode=/i.test(arg))
  ) return undefined;
  if (
    sub === 'ls-files' && (args.length === 3 || (args.length === 4 && args[3] === '-z'))
    && args[1] === '--others' && args[2] === '--exclude-standard'
  ) {
    const files = await tryListWorktreeFilesFast(cwd, 'untracked');
    if (files === undefined) return undefined;
    if (args.length === 4) return files.length === 0 ? '' : `${files.join('\0')}\0`;
    return plainNameLines(files);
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
  if (sub === 'diff') {
    const trimmed = args[args.length - 1] === '--' ? args.slice(1, -1) : args.slice(1);
    const allowedDiffFlags = new Set([
      '--name-only', '--numstat', '-z', '-M', '--find-renames', '--no-renames',
      '--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules=none', '--end-of-options',
    ]);
    const flags: string[] = [];
    const revs: string[] = [];
    let validDiffArgs = true;
    let afterEndOfOpts = false;
    for (const tok of trimmed) {
      if (!afterEndOfOpts && tok === '--end-of-options') {
        flags.push(tok);
        afterEndOfOpts = true;
      } else if (!afterEndOfOpts && tok.startsWith('-')) {
        if (!allowedDiffFlags.has(tok)) { validDiffArgs = false; break; }
        flags.push(tok);
      } else {
        revs.push(tok);
      }
    }
    const isNameOnly = flags.includes('--name-only') && !flags.includes('--numstat');
    const isNumstat = flags.includes('--numstat') && !flags.includes('--name-only') && !flags.includes('-z');
    let revA: string | undefined;
    let revB: string | undefined;
    if (validDiffArgs && (isNameOnly || isNumstat)) {
      if (revs.length === 2) {
        revA = revs[0];
        revB = revs[1];
      } else if (revs.length === 1 && revs[0] !== undefined && !revs[0].includes('...')) {
        const dotIdx = revs[0].indexOf('..');
        if (dotIdx > 0 && dotIdx === revs[0].lastIndexOf('..') && dotIdx + 2 < revs[0].length) {
          revA = revs[0].slice(0, dotIdx);
          revB = revs[0].slice(dotIdx + 2);
        }
      }
    }
    if (revA !== undefined && revB !== undefined) {
      const dirs = resolveLocalGitDirsSync(cwd);
      const repoFmt = dirs === undefined ? undefined : detectRepoObjectFormatSync(dirs.commonDir);
      const objectsDirs = dirs === undefined || hasReplaceRefsSync(dirs.commonDir) ? undefined : resolveObjectsDirs(dirs.commonDir);
      if (dirs !== undefined && repoFmt !== undefined && objectsDirs !== undefined) {
        const [shaA, shaB] = await Promise.all([
          tryResolveLooseCommit(cwd, revA),
          tryResolveLooseCommit(cwd, revB),
        ]);
        if (typeof shaA === 'string' && typeof shaB === 'string') {
          const tA = readLooseCommitTreeInDirs(objectsDirs, shaA);
          const tB = readLooseCommitTreeInDirs(objectsDirs, shaB);
          const mapA = tA === undefined ? undefined : flattenLooseGeneralTreeSync(objectsDirs, tA, repoFmt);
          const mapB = tB === undefined ? undefined : flattenLooseGeneralTreeSync(objectsDirs, tB, repoFmt);
          if (isNumstat && mapA !== undefined && mapB !== undefined) {
            const commonState = getSyncTurnCommonDirState(dirs.commonDir);
            let combinedCfg = commonState.rawConfig;
            let cfgSafe = !/\[(?:include|includeIf)\b/i.test(combinedCfg)
              && statSync(join(cwd, '.gitattributes'), { throwIfNoEntry: false }) === undefined
              && (!commonState.hasInfoDir || statSync(join(dirs.commonDir, 'info', 'attributes'), { throwIfNoEntry: false }) === undefined)
              && [...mapA.keys(), ...mapB.keys()].every((p) => !p.endsWith('.gitattributes') && !/[\x00-\x1f\x7f"\\]/.test(p))
              && [...mapA.values(), ...mapB.values()].every((e) => e.mode === 0o100644 || e.mode === 0o100755);
            if (cfgSafe && dirs.gitDir !== dirs.commonDir && statSync(join(dirs.gitDir, 'config.worktree'), { throwIfNoEntry: false }) !== undefined) {
              try {
                const wtCfg = readFileSync(join(dirs.gitDir, 'config.worktree'), 'utf8');
                if (/\[(?:include|includeIf)\b/i.test(wtCfg)) cfgSafe = false;
                else combinedCfg += `\n${wtCfg}`;
              } catch { cfgSafe = false; }
            }
            if (cfgSafe) {
              let quotePath = true;
              let findRenames = true;
              let section = '';
              for (const rawLine of combinedCfg.split(/\r?\n/)) {
                const t = rawLine.trim();
                if (t === '' || t.startsWith('#') || t.startsWith(';')) continue;
                const sec = /^\[([^\]]+)\]$/.exec(t);
                if (sec?.[1] !== undefined) { section = sec[1].trim().toLowerCase(); continue; }
                if (section === 'core') {
                  const kv = /^quotepath\s*=\s*(true|false)$/i.exec(t);
                  if (kv?.[1] !== undefined) quotePath = kv[1].toLowerCase() === 'true';
                } else if (section === 'diff') {
                  const kv = /^renames\s*=\s*(true|false|copies)$/i.exec(t);
                  if (kv?.[1] !== undefined) {
                    if (kv[1].toLowerCase() === 'copies') cfgSafe = false;
                    else findRenames = kv[1].toLowerCase() === 'true';
                  }
                }
              }
              for (const f of flags) {
                if (f === '-M' || f === '--find-renames') findRenames = true;
                else if (f === '--no-renames') findRenames = false;
              }
              const fmtSeg = (s: string): string => {
                if (!quotePath || /^[\x20-\x7e]*$/.test(s)) return s;
                let out = '"';
                for (const b of Buffer.from(s, 'utf8')) {
                  out += b >= 0x80 ? `\\${b.toString(8).padStart(3, '0')}` : String.fromCharCode(b);
                }
                return `${out}"`;
              };
              const fmtRename = (oldP: string, newP: string): string => {
                const aS = oldP.split('/');
                const bS = newP.split('/');
                let p = 0;
                while (p < aS.length - 1 && p < bS.length - 1 && aS[p] === bS[p]) p++;
                let s = 0;
                while (aS.length - 1 - s > p && bS.length - 1 - s > p && aS[aS.length - 1 - s] === bS[bS.length - 1 - s]) s++;
                if (p === 0 && s === 0) return `${fmtSeg(oldP)} => ${fmtSeg(newP)}`;
                const pref = p > 0 ? `${fmtSeg(aS.slice(0, p).join('/'))}/` : '';
                const suf = s > 0 ? `/${fmtSeg(aS.slice(aS.length - s).join('/'))}` : '';
                const midA = fmtSeg(aS.slice(p, aS.length - s).join('/'));
                const midB = fmtSeg(bS.slice(p, bS.length - s).join('/'));
                return `${pref}{${midA} => ${midB}}${suf}`;
              };
              const numstatPair = (oldOid: string | undefined, newOid: string | undefined, displayPath: string, sortPath: string): { readonly sortPath: string; readonly row: string } | undefined => {
                if (oldOid === newOid) return { sortPath, row: `0\t0\t${displayPath}` };
                const oldBytes = oldOid === undefined ? Buffer.alloc(0) : readLooseBlobBytesInDirs(objectsDirs, oldOid);
                const newBytes = newOid === undefined ? Buffer.alloc(0) : readLooseBlobBytesInDirs(objectsDirs, newOid);
                if (oldBytes === undefined || newBytes === undefined) return undefined;
                if (oldBytes.subarray(0, 8000).includes(0) || newBytes.subarray(0, 8000).includes(0)) {
                  return { sortPath, row: `-\t-\t${displayPath}` };
                }
                const oldLines = splitExactDiffLines(oldBytes);
                const newLines = splitExactDiffLines(newBytes);
                if (oldLines === undefined || newLines === undefined || oldLines.length > 250 || newLines.length > 250) return undefined;
                const common = computeLcsLength(oldLines, newLines);
                return { sortPath, row: `${newLines.length - common}\t${oldLines.length - common}\t${displayPath}` };
              };
              if (cfgSafe) {
                const del: { readonly path: string; readonly oidHex: string }[] = [];
                const add: { readonly path: string; readonly oidHex: string }[] = [];
                const rows: { readonly sortPath: string; readonly row: string }[] = [];
                let numstatOk = true;
                for (const [p, a] of mapA) {
                  const b = mapB.get(p);
                  const aHex = a.oid.toString('hex');
                  if (b === undefined) del.push({ path: p, oidHex: aHex });
                  else {
                    const bHex = b.oid.toString('hex');
                    if (a.mode !== b.mode || aHex !== bHex) {
                      const r = numstatPair(aHex, bHex, fmtSeg(p), p);
                      if (r === undefined) { numstatOk = false; break; }
                      rows.push(r);
                    }
                  }
                }
                for (const [p, b] of mapB) {
                  if (!mapA.has(p)) add.push({ path: p, oidHex: b.oid.toString('hex') });
                }
                if (numstatOk && findRenames && del.length > 0 && add.length > 0) {
                  const usedAdd = new Set<string>();
                  const usedDel = new Set<string>();
                  for (const d of del) {
                    const matches = add.filter((a) => a.oidHex === d.oidHex);
                    const sameDel = del.filter((x) => x.oidHex === d.oidHex);
                    if (matches.length === 1 && sameDel.length === 1 && matches[0] !== undefined) {
                      usedDel.add(d.path);
                      usedAdd.add(matches[0].path);
                      rows.push({ sortPath: matches[0].path, row: `0\t0\t${fmtRename(d.path, matches[0].path)}` });
                    }
                  }
                  if (del.some((d) => !usedDel.has(d.path)) && add.some((a) => !usedAdd.has(a.path))) {
                    numstatOk = false;
                  } else {
                    for (const d of del) {
                      if (!usedDel.has(d.path)) {
                        const r = numstatPair(d.oidHex, undefined, fmtSeg(d.path), d.path);
                        if (r === undefined) { numstatOk = false; break; }
                        rows.push(r);
                      }
                    }
                    for (const a of add) {
                      if (numstatOk && !usedAdd.has(a.path)) {
                        const r = numstatPair(undefined, a.oidHex, fmtSeg(a.path), a.path);
                        if (r === undefined) { numstatOk = false; break; }
                        rows.push(r);
                      }
                    }
                  }
                } else if (numstatOk) {
                  for (const d of del) {
                    const r = numstatPair(d.oidHex, undefined, fmtSeg(d.path), d.path);
                    if (r === undefined) { numstatOk = false; break; }
                    rows.push(r);
                  }
                  for (const a of add) {
                    if (!numstatOk) break;
                    const r = numstatPair(undefined, a.oidHex, fmtSeg(a.path), a.path);
                    if (r === undefined) { numstatOk = false; break; }
                    rows.push(r);
                  }
                }
                if (numstatOk) {
                  rows.sort((x, y) => Buffer.compare(Buffer.from(x.sortPath, 'utf8'), Buffer.from(y.sortPath, 'utf8')));
                  return rows.length === 0 ? '' : `${rows.map((r) => r.row).join('\n')}\n`;
                }
              }
            }
          }
          const nul = flags.includes('-z');
          if (
            isNameOnly && mapA !== undefined && mapB !== undefined
            && [...mapA.values(), ...mapB.values()].every((e) => e.mode !== 0o160000)
            && (nul || [...mapA.keys(), ...mapB.keys()].every((p) => !/[\x00-\x1f\x7f"\\]/.test(p)))
          ) {
            let findRenames = false;
            for (const f of flags) {
              if (f === '-M' || f === '--find-renames') findRenames = true;
              else if (f === '--no-renames') findRenames = false;
            }
            const del: { readonly path: string; readonly key: string }[] = [];
            const add: { readonly path: string; readonly key: string }[] = [];
            const names: string[] = [];
            for (const [p, a] of mapA) {
              const b = mapB.get(p);
              if (b === undefined) del.push({ path: p, key: `${a.mode === 0o120000 ? 'L' : 'F'}:${a.oid.toString('hex')}` });
              else if (a.mode !== b.mode || !a.oid.equals(b.oid)) names.push(p);
            }
            for (const [p, b] of mapB) {
              if (!mapA.has(p)) add.push({ path: p, key: `${b.mode === 0o120000 ? 'L' : 'F'}:${b.oid.toString('hex')}` });
            }
            let ambiguousRenames = false;
            if (findRenames && del.length > 0 && add.length > 0) {
              const usedAdd = new Set<string>();
              const usedDel = new Set<string>();
              for (const d of del) {
                const matches = add.filter((a) => a.key === d.key);
                const sameDel = del.filter((x) => x.key === d.key);
                if (matches.length === 1 && sameDel.length === 1 && matches[0] !== undefined) {
                  usedDel.add(d.path);
                  usedAdd.add(matches[0].path);
                  names.push(matches[0].path);
                }
              }
              if (del.some((d) => !usedDel.has(d.path)) && add.some((a) => !usedAdd.has(a.path))) {
                ambiguousRenames = true;
              } else {
                for (const d of del) if (!usedDel.has(d.path)) names.push(d.path);
                for (const a of add) if (!usedAdd.has(a.path)) names.push(a.path);
              }
            } else {
              for (const d of del) names.push(d.path);
              for (const a of add) names.push(a.path);
            }
            if (!ambiguousRenames) {
              names.sort((x, y) => Buffer.compare(Buffer.from(x, 'utf8'), Buffer.from(y, 'utf8')));
              if (names.length === 0) return '';
              return nul ? `${names.join('\0')}\0` : `${names.join('\n')}\n`;
            }
          }
        }
      }
    }
    return undefined;
  }
  return undefined;
}

const fastGitReads: ReadonlySet<string> = new Set([
  'rev-parse', 'status', 'merge-base', 'diff', 'cat-file', 'show', 'ls-tree', 'ls-files', 'for-each-ref', 'log',
]);
const fastGitWrites: ReadonlySet<string> = new Set(['add', 'commit', 'read-tree', 'push']);
const fastConfigReads: readonly (readonly string[])[] = [[], ['--get'], ['--get-all'], ['--type=bool', '--get']];

export function fastGitKind(args: readonly string[]): 'read' | 'write' | undefined {
  const [command = '', ...rest] = args.slice(gitCommandIndex(args));
  if (fastGitReads.has(command)) return 'read';
  if (fastGitWrites.has(command)) return 'write';
  const [action, ...more] = rest;
  if (command === 'worktree') return action === 'list' ? 'read' : action === 'add' || action === 'remove' ? 'write' : undefined;
  if (command === 'branch') {
    if (action === '-D' || action === '-d') return 'write';
    return (action === '--show-current' || action === '--list') && !more.some((arg) => arg.startsWith('-')) ? 'read' : undefined;
  }
  if (rest.at(-1)?.startsWith('-') !== false) return undefined;
  const flags = rest.slice(0, -1);
  const reads = command === 'config'
    ? fastConfigReads.some((read) => read.length === flags.length && read.every((flag, i) => flag === flags[i]))
    : command === 'symbolic-ref' && flags.every((flag) => flag === '--quiet' || flag === '--short' || flag === '--no-recurse');
  return reads ? 'read' : undefined;
}

export async function tryExecGitInProcess(cwd: string, callerArgs: readonly string[]): Promise<string | undefined> {
  const kind = fastGitKind(callerArgs);
  if (kind !== undefined) {
    if (isSystemGitActive() && statSync(cwd, { throwIfNoEntry: false }) === undefined) {
      const err = new Error(`spawn git ENOENT`) as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    }
    if (isSystemGitActive() && !hasGitEnvOverride()) {
      const dotGitFile = join(cwd, '.git');
      if (lstatSync(dotGitFile, { throwIfNoEntry: false })?.isFile()) {
        let raw = '';
        let unreadable = false;
        try { raw = readFileSync(dotGitFile, 'utf8'); } catch { unreadable = true; }
        if (!unreadable && !raw.startsWith('gitdir: ')) {
          throw Object.assign(new Error(`Command failed: git ${callerArgs.join(' ')}`), {
            code: 128,
            stdout: '',
            stderr: `fatal: invalid gitfile format: ${dotGitFile}\n`,
          });
        }
      }
    }
    if (kind === 'read') {
      const fast = await tryExecGitReadOnlyInProcess(cwd, callerArgs);
      if (fast !== undefined) return fast;
    } else {
      try {
        const fast = await tryExecGitWriteInProcess(cwd, callerArgs);
        if (fast !== undefined) return fast;
      } finally {
        invalidateMutableSyncTurnGitState(callerArgs);
      }
    }
    return tryExecGitSyncInProcess(cwd, callerArgs);
  }
  return undefined;
}

export async function execGit(cwd: string, callerArgs: readonly string[], options?: ExecGitOptions): Promise<string> {
  const args = [...callerArgs];
  if (options?.runner === undefined) {
    const fast = await tryExecGitInProcess(cwd, args);
    if (fast !== undefined) return fast;
  }
  const runner = options?.runner ?? runGit;
  const sleep = options?.sleep ?? delay;
  const retryable = args.length === retryableReadArgs.length
    && retryableReadArgs.every((arg, index) => args[index] === arg);
  for (const delayMs of retryable ? [10, 30] : []) {
    try {
      return await runner(cwd, args);
    } catch (error) {
      if (!await isUnfinishedWorktreeRead(cwd, error, runner)) throw error;
      await sleep(delayMs);
    }
  }
  return runner(cwd, args);
}

function hasGitEnvOverride(): boolean {
  const env = ambientEnv();
  return Boolean(
    prefersNativeGit() || env.GIT_DIR || env.GIT_WORK_TREE || env.GIT_COMMON_DIR
    || env.GIT_OBJECT_DIRECTORY || env.GIT_ALTERNATE_OBJECT_DIRECTORIES
    || env.GIT_NAMESPACE || env.GIT_REPLACE_REF_BASE || env.GIT_CEILING_DIRECTORIES,
  );
}

export function resolveLocalGitDirs(
  worktreeRoot: string,
): Promise<{ readonly gitDir: string; readonly commonDir: string } | undefined> {
  return Promise.resolve(resolveLocalGitDirsSync(worktreeRoot));
}

type LocalGitDirs = NonNullable<Awaited<ReturnType<typeof resolveLocalGitDirs>>>;

function resolveLocalGitDirsFromCwdSync(
  cwd: string,
): LocalGitDirs | undefined {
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
): Promise<LocalGitDirs | undefined> {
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

function isSystemConfigDisabled(env: NodeJS.ProcessEnv): boolean {
  return /^(?:1|true|yes|on)$/i.test(env.GIT_CONFIG_NOSYSTEM ?? '');
}

function isSystemConfigAmbiguous(env: NodeJS.ProcessEnv): boolean {
  if (isSystemConfigDisabled(env)) return false;
  if (!/^(?:0|false|no|off)?$/i.test(env.GIT_CONFIG_NOSYSTEM ?? '')) return true;
  const path = env.GIT_CONFIG_SYSTEM ?? '';
  return !isDisabledConfigPath(path) && (!isAbsolute(path) || /[\\/]\.\.(?:[\\/]|$)/.test(path));
}

function hasBenignGitConfigEnv(env: NodeJS.ProcessEnv = ambientEnv()): boolean {
  if (env.GIT_CONFIG_PARAMETERS || isSystemConfigAmbiguous(env)) return false;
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

interface GitCommonDirState {
  readonly objectsDirs: readonly string[] | undefined;
  readonly hasReplaceRefs: boolean;
  readonly objectFormat: 'sha1' | 'sha256' | undefined;
  readonly rawConfig: string;
  readonly hasInfoDir: boolean;
  readonly excludeIsBlank: boolean;
  hasPackedRefs?: boolean;
  hasShallow?: boolean;
  hasRemotesDir?: boolean;
}

const syncTurnCommonDirState = new Map<string, GitCommonDirState>();
let syncTurnClearScheduled = false;
let cliTurnScopeDepth = 0;
let gitWorktreeMutationEpoch = 0;

export function getGitWorktreeMutationEpoch(): number {
  return gitWorktreeMutationEpoch;
}

const syncTurnGitBinaryCache = new Map<string, { readonly candidate: string; readonly resolved: string } | null>();
const syncTurnResolvedRefCache = new Map<string, string | null>();
const syncTurnWorktreeRootCache = new Map<string, string | null>();

export function clearSyncTurnGitCache(): void {
  gitWorktreeMutationEpoch += 1;
  syncTurnCommonDirState.clear();
  syncTurnLocalDirsCache.clear();
  syncTurnLooseObjectCache.clear();
  syncTurnGitBinaryCache.clear();
  syncTurnResolvedRefCache.clear();
  syncTurnWorktreeRootCache.clear();
}

export function enterGitCliTurnScope(): void {
  syncTurnCommonDirState.clear();
  syncTurnLocalDirsCache.clear();
  syncTurnLooseObjectCache.clear();
  syncTurnResolvedRefCache.clear();
  syncTurnWorktreeRootCache.clear();
  cliTurnScopeDepth += 1;
}

export function leaveGitCliTurnScope(): void {
  if (cliTurnScopeDepth > 0) cliTurnScopeDepth -= 1;
  syncTurnCommonDirState.clear();
  syncTurnLocalDirsCache.clear();
  syncTurnLooseObjectCache.clear();
  syncTurnResolvedRefCache.clear();
  syncTurnWorktreeRootCache.clear();
}

function invalidateMutableSyncTurnGitState(args?: readonly string[]): void {
  if (args !== undefined && args.some((a) => a === 'init' || a === 'worktree' || a === 'clone')) {
    clearSyncTurnGitCache();
    return;
  }
  syncTurnCommonDirState.clear();
  syncTurnResolvedRefCache.clear();
}

function scheduleSyncTurnGitCacheClear(): void {
  if (cliTurnScopeDepth > 0 || syncTurnClearScheduled) return;
  syncTurnClearScheduled = true;
  setImmediate(() => {
    syncTurnClearScheduled = false;
    if (cliTurnScopeDepth === 0) clearSyncTurnGitCache();
  }).unref();
}

function getSyncTurnCommonDirState(commonDir: string): GitCommonDirState {
  const existing = syncTurnCommonDirState.get(commonDir);
  if (existing !== undefined) return existing;
  scheduleSyncTurnGitCacheClear();
  const computeObjectsDirs = (): readonly string[] | undefined => {
    const primary = join(commonDir, 'objects');
    if (statSync(join(primary, 'info', 'alternates'), { throwIfNoEntry: false }) === undefined) {
      return [primary];
    }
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
  };
  let objectsDirsComputed = false;
  let cachedObjectsDirs: readonly string[] | undefined;
  let cachedHasReplaceRefs: boolean | undefined;
  let cachedCfgInfo: { readonly fmt: 'sha1' | 'sha256' | undefined; readonly raw: string } | undefined;
  let cachedInfoDir: boolean | undefined;
  const state = {
    get objectsDirs(): readonly string[] | undefined {
      if (!objectsDirsComputed) {
        objectsDirsComputed = true;
        cachedObjectsDirs = computeObjectsDirs();
      }
      return cachedObjectsDirs;
    },
    get hasReplaceRefs(): boolean {
      cachedHasReplaceRefs ??= statSync(join(commonDir, 'refs', 'replace'), { throwIfNoEntry: false }) !== undefined;
      return cachedHasReplaceRefs;
    },
    get objectFormat(): 'sha1' | 'sha256' | undefined {
      cachedCfgInfo ??= computeRepoConfigSync(commonDir);
      return cachedCfgInfo.fmt;
    },
    get rawConfig(): string {
      cachedCfgInfo ??= computeRepoConfigSync(commonDir);
      return cachedCfgInfo.raw;
    },
    get hasInfoDir(): boolean {
      cachedInfoDir ??= statSync(join(commonDir, 'info'), { throwIfNoEntry: false })?.isDirectory() === true;
      return cachedInfoDir;
    },
    get excludeIsBlank(): boolean {
      let excludeRaw = '';
      try { excludeRaw = readFileSync(join(commonDir, 'info', 'exclude'), 'utf8'); } catch {}
      return excludeRaw.split(/\r?\n/).every((line) => line.trim() === '' || line.startsWith('#'));
    },
  };
  syncTurnCommonDirState.set(commonDir, state);
  return state;
}

function hasPackedRefsTurnSync(commonDir: string): boolean {
  const st = getSyncTurnCommonDirState(commonDir);
  st.hasPackedRefs ??= statSync(join(commonDir, 'packed-refs'), { throwIfNoEntry: false }) !== undefined;
  return st.hasPackedRefs;
}

function hasShallowTurnSync(commonDir: string): boolean {
  const st = getSyncTurnCommonDirState(commonDir);
  st.hasShallow ??= statSync(join(commonDir, 'shallow'), { throwIfNoEntry: false }) !== undefined;
  return st.hasShallow;
}

function hasRemotesDirTurnSync(commonDir: string): boolean {
  const st = getSyncTurnCommonDirState(commonDir);
  st.hasRemotesDir ??= statSync(join(commonDir, 'refs', 'remotes'), { throwIfNoEntry: false }) !== undefined;
  return st.hasRemotesDir;
}

function resolveObjectsDirs(commonDir: string): readonly string[] | undefined {
  return getSyncTurnCommonDirState(commonDir).objectsDirs;
}

function hasReplaceRefsSync(commonDir: string): boolean {
  return getSyncTurnCommonDirState(commonDir).hasReplaceRefs;
}

export async function resolveRepositoryObjectsDirs(
  worktreeRoot: string,
  ignoreReplaceRefs = false,
): Promise<readonly string[] | undefined> {
  const dirs = await resolveLocalGitDirsFromCwd(worktreeRoot);
  if (dirs === undefined) return undefined;
  if (!ignoreReplaceRefs && hasReplaceRefsSync(dirs.commonDir)) {
    return undefined;
  }
  return resolveObjectsDirs(dirs.commonDir);
}

const looseObjectCache = new Map<string, { readonly size: number; readonly mtimeMs: number; readonly data: Buffer }>();
const syncTurnLooseObjectCache = new Map<string, { readonly compressedSize: number; readonly data: Buffer }>();

function tryReadLooseObjectFromDirs(
  objectsDirs: readonly string[],
  sha: string,
  maxCompressed = 65_536,
  inflateOptions: { readonly maxOutputLength?: number } = {},
): Buffer | undefined {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) return undefined;
  scheduleSyncTurnGitCacheClear();
  for (const dir of objectsDirs) {
    const objPath = join(dir, sha.slice(0, 2), sha.slice(2));
    const turnHit = syncTurnLooseObjectCache.get(objPath);
    if (turnHit !== undefined) {
      return maxCompressed > 0 && turnHit.compressedSize > maxCompressed ? undefined : turnHit.data;
    }
    const st = statSync(objPath, { throwIfNoEntry: false });
    if (!st?.isFile()) {
      continue;
    }
    if (maxCompressed > 0 && st.size > maxCompressed) return undefined;
    const cached = looseObjectCache.get(objPath);
    if (cached !== undefined && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
      syncTurnLooseObjectCache.set(objPath, { compressedSize: st.size, data: cached.data });
      return cached.data;
    }
    try {
      const data = inflateSync(readFileSync(objPath), inflateOptions);
      if (looseObjectCache.size >= 1024) {
        const oldest = looseObjectCache.keys().next().value;
        if (oldest !== undefined) looseObjectCache.delete(oldest);
      }
      looseObjectCache.set(objPath, { size: st.size, mtimeMs: st.mtimeMs, data });
      syncTurnLooseObjectCache.set(objPath, { compressedSize: st.size, data });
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
  const hasPackedRefs = hasPackedRefsTurnSync(dirs.commonDir);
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
  if (
    (!/^[0-9a-f]{40}$/.test(ancestorSha) && !/^[0-9a-f]{64}$/.test(ancestorSha))
    || ancestorSha.length !== descendantSha.length
    || !/^[0-9a-f]+$/.test(descendantSha)
  ) return undefined;
  const dirs = await resolveLocalGitDirs(worktreeRoot);
  if (dirs === undefined) return undefined;
  const commonState = getSyncTurnCommonDirState(dirs.commonDir);
  if (commonState.hasReplaceRefs) return undefined;
  if (commonState.hasInfoDir && statSync(join(dirs.commonDir, 'info', 'grafts'), { throwIfNoEntry: false }) !== undefined) return undefined;
  if (hasShallowTurnSync(dirs.commonDir)) return undefined;
  const objectsDirs = commonState.objectsDirs;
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
  const commonState = getSyncTurnCommonDirState(dirs.commonDir);
  if (commonState.hasReplaceRefs) return undefined;
  if (commonState.hasInfoDir && statSync(join(dirs.commonDir, 'info', 'grafts'), { throwIfNoEntry: false }) !== undefined) return undefined;
  if (hasShallowTurnSync(dirs.commonDir)) return undefined;
  const objectsDirs = commonState.objectsDirs;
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

export function tryReadLooseCommitTreeSync(worktreeRoot: string, commitSha: string): string | undefined {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commitSha)) return undefined;
  const dirs = resolveLocalGitDirsSync(worktreeRoot);
  if (dirs === undefined) return undefined;
  if (hasReplaceRefsSync(dirs.commonDir)) return undefined;
  const objectsDirs = resolveObjectsDirs(dirs.commonDir);
  if (objectsDirs === undefined) return undefined;
  return readLooseCommitTreeInDirs(objectsDirs, commitSha);
}

export async function tryReadLooseCommitTree(worktreeRoot: string, commitSha: string): Promise<string | undefined> {
  return tryReadLooseCommitTreeSync(worktreeRoot, commitSha);
}

const repoObjectFormatCache = new Map<string, {
  readonly size: number;
  readonly mtimeMs: number;
  readonly fmt: 'sha1' | 'sha256' | undefined;
  readonly raw: string;
}>();

function computeRepoConfigSync(commonDir: string): { readonly fmt: 'sha1' | 'sha256' | undefined; readonly raw: string } {
  const cfgPath = join(commonDir, 'config');
  const st = statSync(cfgPath, { throwIfNoEntry: false });
  if (!st?.isFile()) return { fmt: undefined, raw: '' };
  const cached = repoObjectFormatCache.get(cfgPath);
  if (cached !== undefined && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
    return { fmt: cached.fmt, raw: cached.raw };
  }
  try {
    const cfg = readFileSync(cfgPath, 'utf8');
    const m = /^\s*objectformat\s*=\s*(\S+)\s*$/im.exec(cfg);
    const rawFmt = m?.[1]?.toLowerCase();
    const fmt = !rawFmt ? 'sha1' : (rawFmt === 'sha1' || rawFmt === 'sha256' ? rawFmt : undefined);
    if (repoObjectFormatCache.size >= 256) repoObjectFormatCache.clear();
    repoObjectFormatCache.set(cfgPath, { size: st.size, mtimeMs: st.mtimeMs, fmt, raw: cfg });
    return { fmt, raw: cfg };
  } catch {
    return { fmt: undefined, raw: '' };
  }
}

function trackConfigRead(commonDir: string): () => string | undefined {
  const cfgPath = join(commonDir, 'config');
  const before = repoObjectFormatCache.get(cfgPath);
  return () => {
    const current = repoObjectFormatCache.get(cfgPath);
    return current === before ? undefined : current?.raw;
  };
}

const localExcludeSetting = /\bexcludesfile\b|\[include/i;

function localExcludesMayApply(dirs: LocalGitDirs, freshConfig: string | undefined): boolean {
  try {
    const shared = freshConfig ?? readFileSync(join(dirs.commonDir, 'config'), 'utf8');
    if (localExcludeSetting.test(shared)) return true;
    if (!/worktreeConfig/i.test(shared)) return false;
    const worktreeConfig = join(dirs.gitDir, 'config.worktree');
    const st = statSync(worktreeConfig, { throwIfNoEntry: false });
    return st !== undefined && (!st.isFile() || localExcludeSetting.test(readFileSync(worktreeConfig, 'utf8')));
  } catch {
    return true;
  }
}

function once(check: () => boolean): () => boolean {
  let result: boolean | undefined;
  return () => (result ??= check());
}

function detectRepoObjectFormatSync(commonDir: string): 'sha1' | 'sha256' | undefined {
  return getSyncTurnCommonDirState(commonDir).objectFormat;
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
  const commonState = getSyncTurnCommonDirState(dirs.commonDir);
  if (!ignoreReplaceRefs && commonState.hasReplaceRefs) {
    return undefined;
  }
  const cacheKey = `${dirs.gitDir}\0${ignoreReplaceRefs ? '1' : '0'}\0${ref}`;
  if (syncTurnResolvedRefCache.has(cacheKey)) {
    return syncTurnResolvedRefCache.get(cacheKey);
  }
  scheduleSyncTurnGitCacheClear();
  const remember = (val: string | null | undefined): string | null | undefined => {
    if (val !== undefined) syncTurnResolvedRefCache.set(cacheKey, val);
    return val;
  };
  const objectsDirs = commonState.objectsDirs;
  if (objectsDirs === undefined) return undefined;
  if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(ref) && isLooseCommitInDirs(objectsDirs, ref)) {
    return remember(ref);
  }
  const repoFmt = commonState.objectFormat;
  if (repoFmt === undefined) return undefined;
  const expectedHexLen = repoFmt === 'sha256' ? 64 : 40;
  let cachedLooseOnly: boolean | undefined;
  const getLooseOnly = (): boolean => {
    cachedLooseOnly ??= isLooseOnlyRepoFormat(dirs.commonDir, objectsDirs) !== undefined;
    return cachedLooseOnly;
  };
  let cachedHasPackedRefs: boolean | undefined;
  const getHasPackedRefs = (): boolean => {
    cachedHasPackedRefs ??= hasPackedRefsTurnSync(dirs.commonDir);
    return cachedHasPackedRefs;
  };
  if (ref.includes(':') && getLooseOnly()) return null;
  const firstParentMatch = /^([A-Za-z0-9._/@-]+)(?:\^1?|~1)$/.exec(ref);
  if (
    firstParentMatch?.[1] !== undefined
    && !firstParentMatch[1].includes('..')
    && !hasShallowTurnSync(dirs.commonDir)
    && !(commonState.hasInfoDir && statSync(join(dirs.commonDir, 'info', 'grafts'), { throwIfNoEntry: false }) !== undefined)
  ) {
    const baseTarget = firstParentMatch[1] === '@' ? 'HEAD' : firstParentMatch[1];
    const baseCommit = await tryResolveLooseCommit(worktreeRoot, baseTarget, ignoreReplaceRefs);
    if (typeof baseCommit !== 'string') return baseCommit;
    const parents = readLooseCommitParentsInDirs(objectsDirs, baseCommit);
    if (parents === undefined) return undefined;
    if (parents.length === 0) return remember(null);
    const firstParent = parents[0];
    return firstParent !== undefined && isLooseCommitInDirs(objectsDirs, firstParent) ? remember(firstParent) : undefined;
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
    && (dirs.gitDir === dirs.commonDir || statSync(join(dirs.commonDir, normalizedRef), { throwIfNoEntry: false }) === undefined)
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
    if (refToRead.startsWith('refs/remotes/') && !getHasPackedRefs() && !hasRemotesDirTurnSync(dirs.commonDir)) {
      return remember(null);
    }
    const refPath: string = refToRead === 'HEAD' ? join(dirs.gitDir, 'HEAD') : join(dirs.commonDir, refToRead);
    let raw: string;
    try {
      raw = readFileSync(refPath, 'utf8');
    } catch (err) {
      const code = typeof err === 'object' && err !== null && 'code' in err ? (err as { readonly code?: unknown }).code : undefined;
      if (code === 'ENOENT') {
        return refToRead !== 'HEAD' && !getHasPackedRefs() ? remember(null) : undefined;
      }
      return undefined;
    }
    const trimmed: string = raw.replace(/\r?\n$/, '');
    if (trimmed.startsWith('ref: ')) {
      const next: string = trimmed.slice('ref: '.length);
      if (!next.startsWith('refs/') || next.includes('..')) return undefined;
      refToRead = next;
      continue;
    }
    if (trimmed.length !== expectedHexLen || !/^[0-9a-f]+$/.test(trimmed)) return remember(null);
    const resolvedCommit = peelLooseObjectToCommitInDirs(objectsDirs, trimmed, expectedHexLen, getLooseOnly);
    if (resolvedCommit !== undefined && refToRead !== ref) {
      syncTurnResolvedRefCache.set(`${dirs.gitDir}\0${ignoreReplaceRefs ? '1' : '0'}\0${refToRead}`, resolvedCommit);
    }
    return remember(resolvedCommit);
  }
  return undefined;
}

export function gitWorktreeRootSync(cwd: string): string | undefined {
  if (hasGitEnvOverride()) return undefined;
  const turnHit = syncTurnWorktreeRootCache.get(cwd);
  if (turnHit !== undefined) return turnHit ?? undefined;
  scheduleSyncTurnGitCacheClear();
  let current: string;
  try {
    current = realpathSync(cwd);
  } catch {
    syncTurnWorktreeRootCache.set(cwd, null);
    return undefined;
  }
  const canonicalHit = syncTurnWorktreeRootCache.get(current);
  if (canonicalHit !== undefined) {
    syncTurnWorktreeRootCache.set(cwd, canonicalHit);
    return canonicalHit ?? undefined;
  }
  if (resolveLocalGitDirsSync(current) !== undefined) {
    syncTurnWorktreeRootCache.set(current, current);
    syncTurnWorktreeRootCache.set(cwd, current);
    return current;
  }
  for (;;) {
    const dotGitPath = join(current, '.git');
    const dotGit = statSync(dotGitPath, { throwIfNoEntry: false });
    if (dotGit !== undefined) {
      if (dotGit.isDirectory()) {
        const head = lstatSync(join(dotGitPath, 'HEAD'), { throwIfNoEntry: false });
        const res = head !== undefined && !head.isDirectory() ? current : undefined;
        syncTurnWorktreeRootCache.set(cwd, res ?? null);
        return res;
      }
      if (dotGit.isFile()) {
        try {
          const text = readFileSync(dotGitPath, 'utf8');
          if (text.startsWith('gitdir: ')) {
            const target = resolve(current, text.slice('gitdir: '.length).replace(/\r?\n$/, ''));
            const head = lstatSync(join(target, 'HEAD'), { throwIfNoEntry: false });
            const res = head !== undefined && !head.isDirectory() ? current : undefined;
            syncTurnWorktreeRootCache.set(cwd, res ?? null);
            return res;
          }
        } catch {}
      }
      syncTurnWorktreeRootCache.set(cwd, null);
      return undefined;
    }
    const parent = dirname(current);
    if (parent === current) {
      syncTurnWorktreeRootCache.set(cwd, '');
      return '';
    }
    current = parent;
  }
}

export async function gitWorktreeRoot(cwd: string): Promise<string> {
  if (!hasGitEnvOverride()) {
    const turnHit = syncTurnWorktreeRootCache.get(cwd);
    if (turnHit === '') {
      throw new Error('fatal: not a git repository (or any of the parent directories): .git');
    }
    if (typeof turnHit === 'string') return turnHit;
    if (resolveLocalGitDirsSync(cwd) !== undefined) {
      try {
        const resolved = realpathSync(cwd);
        scheduleSyncTurnGitCacheClear();
        syncTurnWorktreeRootCache.set(cwd, resolved);
        return resolved;
      } catch {}
    }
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
    let canonical: string | undefined;
    try { canonical = realpathSync(cwd); } catch {}
    if (canonical !== undefined) {
      let current = canonical;
      for (;;) {
        const dotGitPath = join(current, '.git');
        const dotGit = statSync(dotGitPath, { throwIfNoEntry: false });
        if (dotGit !== undefined) {
          if (dotGit.isDirectory()) {
            const head = lstatSync(join(dotGitPath, 'HEAD'), { throwIfNoEntry: false });
            if (head !== undefined && !head.isDirectory()) {
              scheduleSyncTurnGitCacheClear();
              syncTurnWorktreeRootCache.set(cwd, current);
              return current;
            }
          } else if (dotGit.isFile()) {
            let text = '';
            try { text = readFileSync(dotGitPath, 'utf8'); } catch {}
            if (text.startsWith('gitdir: ')) {
              const target = resolve(current, text.slice('gitdir: '.length).replace(/\r?\n$/, ''));
              if (statSync(target, { throwIfNoEntry: false }) === undefined) {
                throw new Error(`fatal: not a git repository: ${target}`);
              }
              const head = lstatSync(join(target, 'HEAD'), { throwIfNoEntry: false });
              if (head !== undefined && !head.isDirectory()) {
                scheduleSyncTurnGitCacheClear();
                syncTurnWorktreeRootCache.set(cwd, current);
                return current;
              }
            }
          }
          break;
        }
        const parent = dirname(current);
        if (parent === current) {
          scheduleSyncTurnGitCacheClear();
          syncTurnWorktreeRootCache.set(cwd, '');
          if (canonical !== cwd) syncTurnWorktreeRootCache.set(canonical, '');
          throw new Error('fatal: not a git repository (or any of the parent directories): .git');
        }
        current = parent;
      }
    }
  }
  return (await execGit(cwd, ['rev-parse', '--show-toplevel'])).replace(/\r?\n$/, '');
}

function configMayAffectOrigin(path: string): boolean {
  if (path === '' || path === '/dev/null') return false;
  if (!isAbsolute(path)) return true;
  try {
    return !statSync(path).isFile() || /origin|include|insteadOf/i.test(readFileSync(path, 'utf8'));
  } catch (err) {
    return !(err instanceof Error && 'code' in err && (err.code === 'ENOENT' || err.code === 'ENOTDIR'));
  }
}

function sharedConfigMayAffectOrigin(env: NodeJS.ProcessEnv, homeDir: string): boolean {
  if (env.GIT_CONFIG) return true;
  const systemPaths = isSystemConfigDisabled(env)
    ? []
    : env.GIT_CONFIG_SYSTEM !== undefined
      ? [env.GIT_CONFIG_SYSTEM]
      : [systemGitConfigPath(), '/usr/local/etc/gitconfig', '/opt/homebrew/etc/gitconfig'];
  const globalPaths = env.GIT_CONFIG_GLOBAL !== undefined
    ? [env.GIT_CONFIG_GLOBAL]
    : [...new Set([homeDir, env.HOME ?? homeDir])].flatMap((home) => [
      join(home, '.gitconfig'), join(env.XDG_CONFIG_HOME || join(home, '.config'), 'git', 'config'),
    ]);
  return [...systemPaths, ...globalPaths].some(configMayAffectOrigin);
}

function classifyOriginSection(line: string): boolean | undefined {
  const header = /^\[([^\]\\]+)\]$/.exec(line)?.[1]?.trim();
  if (header === undefined || /^remote\.origin$/i.test(header)) return undefined;
  return /^remote\s+"origin"$/i.test(header) && header.endsWith('"origin"');
}

function parsePlainLocalOrigin(localCfg: string): string | undefined {
  if (/include|worktreeConfig/i.test(localCfg)) return undefined;
  let inOrigin = false;
  const urls: string[] = [];
  for (const rawLine of localCfg.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    if (trimmed.startsWith('[')) {
      const match = classifyOriginSection(trimmed);
      if (match === undefined || (!match && /origin/i.test(trimmed))) return undefined;
      inOrigin = match;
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
  return sharedConfigMayAffectOrigin(env, homeOverride ?? env.HOME ?? homedir()) ? undefined : parsed;
}

export async function readRemoteOriginUrlFast(
  worktreeRoot: string,
  homeDir: string,
  env: NodeJS.ProcessEnv = ambientEnv(),
  options?: ExecGitOptions,
): Promise<string> {
  const gitEnv = env.HOME === undefined ? { ...env, HOME: homeDir } : env;
  return withAmbientEnv(gitEnv, async () => {
    if (hasBenignGitConfigEnv(gitEnv) && !sharedConfigMayAffectOrigin(gitEnv, homeDir)) {
      const dirs = await resolveLocalGitDirs(worktreeRoot);
      const localCfg = dirs === undefined ? '' : getSyncTurnCommonDirState(dirs.commonDir).rawConfig;
      const parsed = localCfg === '' ? undefined : parsePlainLocalOrigin(localCfg);
      if (parsed !== undefined) return parsed;
    }
    return execGit(worktreeRoot, ['config', '--get', 'remote.origin.url'], options).then((value) => value.trim()).catch(() => '');
  });
}

export async function gitPrimaryRepoRoot(repoRoot: string): Promise<string | undefined> {
  let canonicalRoot: string | undefined;
  try { canonicalRoot = realpathSync(repoRoot); } catch {}
  if (canonicalRoot === undefined) return undefined;
  if ((prefersNativeGit() || !hasGitEnvOverride()) && lstatSync(join(canonicalRoot, '.git'), { throwIfNoEntry: false })?.isSymbolicLink()) {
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
    try { canonicalGitDir = realpathSync(resolve(canonicalRoot, rawGitDir)); } catch { canonicalGitDir = undefined; }
    try { canonicalCommonDir = realpathSync(resolve(canonicalRoot, rawCommonDir)); } catch { canonicalCommonDir = undefined; }
  }
  if (canonicalGitDir === undefined || canonicalCommonDir === undefined) return undefined;
  if (basename(canonicalCommonDir) !== '.git') return undefined;
  if (canonicalGitDir === canonicalCommonDir || dirname(canonicalGitDir) !== join(canonicalCommonDir, 'worktrees')) {
    return undefined;
  }
  let rawBacklink: string | undefined;
  try {
    rawBacklink = readFileSync(join(canonicalGitDir, 'gitdir'), 'utf8').replace(/\r?\n$/, '');
  } catch {}
  if (!rawBacklink) return undefined;
  const resolvedBacklink = resolve(canonicalGitDir, rawBacklink);
  const backlinkWorktree = basename(resolvedBacklink) === '.git' ? dirname(resolvedBacklink) : resolvedBacklink;
  let canonicalBacklink: string | undefined;
  try { canonicalBacklink = realpathSync(backlinkWorktree); } catch {}
  if (canonicalBacklink !== canonicalRoot) return undefined;
  const env = ambientEnv();
  const configText = !env.GIT_CONFIG_COUNT && !env.GIT_CONFIG_PARAMETERS
    ? getSyncTurnCommonDirState(canonicalCommonDir).rawConfig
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
  let primaryRoot: string | undefined;
  try { primaryRoot = realpathSync(dirname(canonicalCommonDir)); } catch {}
  return primaryRoot === undefined || primaryRoot === canonicalRoot ? undefined : primaryRoot;
}

let cachedSysGitattributesExists: boolean | undefined;
const unsafeModeConfig = process.platform === 'win32' ? '' : String.raw`|^\s*filemode\s*=\s*false\b`;
const unsafeSharedConfig = String.raw`\[(?:include|includeIf|filter|submodule)\b|^\s*(?:autocrlf|safecrlf|eol|excludesfile|attributesfile|worktree)\s*=${unsafeModeConfig}`;
const unsafeDirectTreeConfig = new RegExp(String.raw`^\s*\[include(?:if)?\b|\[submodule\b|^\s*(?:autocrlf|safecrlf|eol|attributesfile|worktree)\s*=|^\s*objectformat\s*=(?!\s*sha1[ \t]*$)${unsafeModeConfig}`, 'im');
const unsafeLocalTreeConfig = new RegExp(String.raw`${unsafeSharedConfig}|^\s*objectformat\s*=(?!\s*sha1[ \t]*$)`, 'im');
const unsafeCommitCfg = process.platform === 'win32' ? new RegExp(unsafeSharedConfig, 'im') : new RegExp(String.raw`${unsafeSharedConfig}|^\s*symlinks\s*=\s*false\b`, 'im');
const leadingConfigSections = /^(?:\s*(\[(?:"(?:\\.|[^"\\\n])*"|[^\]"\n])*\]))+/gm;

const plainInclude = /^[ \t]*\[include\][ \t]*\r?\n[ \t]*path[ \t]*=[ \t]*([\w-][\w.-]*)[ \t]*\r?$/im;
const profileLine = /^[ \t]*(?:\[user\][ \t]*|(?:name|email)[ \t]*=[^\\"#;\x00-\x1f\x7f]*)?$/i;

function isPlainProfile(text: string): boolean {
  return /^\s*(?:\[user\]|$)/i.test(text) && text.split(/\r?\n/).every((line) => profileLine.test(line));
}

function includesOnlyPlainProfile(filePath: string, text: string): boolean {
  const [before, name, after, ...rest] = text.split(plainInclude);
  if (before === undefined || name === undefined || after === undefined || rest.length > 0) return false;
  if (!isPlainProfile(before) || !isPlainProfile(after)) return false;
  const included = `${dirname(filePath)}/${name}`;
  return statSync(included).isFile() && isPlainProfile(readFileSync(included, 'utf8'));
}

function inspectSharedConfigSync(filePath: string, acceptPlainInclude: boolean): 'absent' | 'present' | 'unsafe' {
  if (!isAbsolute(filePath)) return 'unsafe';
  try {
    const st = statSync(filePath, { throwIfNoEntry: false });
    if (st === undefined) return 'absent';
    if (!st.isFile()) return 'unsafe';
    const raw = readFileSync(filePath, 'utf8');
    const text = raw.replace(leadingConfigSections, '$&\n$1\n');
    if (unsafeDirectTreeConfig.test(text)) {
      return acceptPlainInclude && includesOnlyPlainProfile(filePath, raw) ? 'absent' : 'unsafe';
    }
    return /^\s*excludesfile\s*=/im.test(text) ? 'present' : 'absent';
  } catch {
    return 'unsafe';
  }
}

const disabledAttributesFile = /^[ \t]*(?:\[core\][ \t]*)?attributesfile[ \t]*=[ \t]*(?:\/dev\/null)?[ \t]*$/gim;

function textMaySetAttributesFile(text: string): boolean {
  return /\battributesfile\b|\[include/i.test(text.replace(disabledAttributesFile, ''));
}

function configMayMatch(filePath: string, matches: (text: string) => boolean): boolean {
  const st = statSync(filePath, { throwIfNoEntry: false });
  if (st === undefined) return false;
  return !st.isFile() || matches(readFileSync(filePath, 'utf8'));
}

function isDisabledConfigPath(path: string): boolean {
  return path === '' || path === '/dev/null' || (process.platform === 'win32' && /^nul$/i.test(path));
}

function attributesHome(env: NodeJS.ProcessEnv, systemDisabled: boolean): string | undefined {
  if (env.HOME !== undefined || process.platform !== 'win32') return env.HOME;
  if (env.USERPROFILE !== undefined) return env.USERPROFILE;
  const isolated = systemDisabled && env.GIT_CONFIG_GLOBAL !== undefined && isDisabledConfigPath(env.GIT_CONFIG_GLOBAL);
  return isolated ? undefined : homedir();
}

function hasInlineAttributesFile(env: NodeJS.ProcessEnv): boolean {
  for (let i = 0; i < Number(env.GIT_CONFIG_COUNT ?? 0); i++) {
    if ((env[`GIT_CONFIG_KEY_${i}`] ?? '').toLowerCase() === 'core.attributesfile') return true;
  }
  return false;
}

function userConfigPaths(
  worktreeRoot: string,
  env: NodeJS.ProcessEnv,
): { readonly userDir: string | undefined; readonly configs: readonly string[] } {
  const systemDisabled = isSystemConfigDisabled(env);
  const home = attributesHome(env, systemDisabled);
  const userDir = env.XDG_CONFIG_HOME || (home === undefined ? undefined : `${home}/.config`);
  const configs: string[] = [];
  if (!systemDisabled) {
    configs.push(...(env.GIT_CONFIG_SYSTEM !== undefined
      ? [env.GIT_CONFIG_SYSTEM]
      : [systemGitConfigPath(), '/usr/local/etc/gitconfig', '/opt/homebrew/etc/gitconfig']));
  }
  if (env.GIT_CONFIG_GLOBAL !== undefined) configs.push(env.GIT_CONFIG_GLOBAL);
  else {
    if (home !== undefined) configs.push(`${home}/.gitconfig`);
    if (userDir !== undefined) configs.push(`${userDir}/git/config`);
  }
  const locate = (path: string): string => isAbsolute(path) ? path : `${realpathSync(worktreeRoot)}/${path}`;
  return {
    userDir: userDir === undefined ? undefined : locate(userDir),
    configs: configs.filter((path) => !isDisabledConfigPath(path)).map((path) => locate(path)),
  };
}

function userAttributesMayApply(worktreeRoot: string, commonDir: string, env: NodeJS.ProcessEnv = ambientEnv()): boolean {
  if (!hasBenignGitConfigEnv(env)) return true;
  if (hasInlineAttributesFile(env)) return false;
  const localCfg = getSyncTurnCommonDirState(commonDir).rawConfig;
  if (/worktreeConfig/i.test(localCfg) || textMaySetAttributesFile(localCfg)) return true;
  try {
    const { userDir, configs } = userConfigPaths(worktreeRoot, env);
    if (userDir !== undefined && statSync(`${userDir}/git/attributes`, { throwIfNoEntry: false }) !== undefined) return true;
    return configs.some((path) => configMayMatch(path, textMaySetAttributesFile));
  } catch {
    return true;
  }
}

function textMaySetMergeSubject(text: string): boolean {
  return /\[(?:merge|include(?:if)?)\b|\bmergeoptions\b/i.test(text);
}

function isConfiguredRemoteBranch(commonDir: string, name: string): boolean {
  const config = readFileSync(join(commonDir, 'config'), 'utf8');
  const remotes = [...config.matchAll(/^[ \t]*\[remote[ \t]+"([^"\\\r\n]+)"\][ \t]*\r?$/gim)];
  return remotes.some(([, remote]) => remote !== undefined && name.startsWith(`${remote}/`));
}

function tryDefaultMergeSubjectSync(
  worktreeRoot: string,
  { gitDir, commonDir }: LocalGitDirs,
  env: NodeJS.ProcessEnv,
  target: string,
  headSha: string,
  otherSha: string,
): string | undefined {
  const pointsTo = (ref: string, sha: string): boolean =>
    readFileSync(join(commonDir, ref), 'utf8').trim() === sha;
  const targetExistsIn = (dirs: readonly string[]): boolean =>
    dirs.some((dir) => existsSync(join(commonDir, dir, target)));
  try {
    const configs = [join(commonDir, 'config'), ...userConfigPaths(worktreeRoot, env).configs];
    if (configs.some((path) => configMayMatch(path, textMaySetMergeSubject))) return undefined;
    let kind = 'commit';
    if (target === otherSha) {
      if (targetExistsIn(['', 'refs', 'refs/tags', 'refs/heads', 'refs/remotes'])) return undefined;
    } else {
      const [, namespace, name] = /^(?:refs\/(heads|remotes)\/)?(?!refs\/)(.+)$/.exec(target) ?? [];
      if (name === undefined || !isSimpleValidBranchName(name)) return undefined;
      const isRemote = namespace === 'remotes' || (namespace === undefined && !targetExistsIn(['refs/heads']));
      if (isRemote) {
        if (!isConfiguredRemoteBranch(commonDir, name)) return undefined;
        if (namespace === undefined && targetExistsIn(['', 'refs', 'refs/tags'])) return undefined;
      }
      if (!pointsTo(`refs/${isRemote ? 'remotes' : 'heads'}/${name}`, otherSha)) return undefined;
      kind = isRemote ? 'remote-tracking branch' : 'branch';
    }
    const head = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim();
    const destination = head === headSha ? 'HEAD' : head.replace(/^ref: refs\/heads\//, '');
    if (head !== headSha && !pointsTo(`refs/heads/${destination}`, headSha)) return undefined;
    const suffix = destination === 'main' || destination === 'master' ? '' : ` into ${destination}`;
    return `Merge ${kind} '${target}'${suffix}`;
  } catch {
    return undefined;
  }
}

interface DiskFileEntry {
  readonly mode: number;
  readonly oid: Buffer;
}

interface DiskTreeWalkState {
  filesSeen: number;
  aborted: boolean;
  readonly files: Map<string, DiskFileEntry>;
  readonly tracked: ReadonlyMap<string, DiskFileEntry>;
  readonly rejectsUntracked: () => boolean;
}

const realpath = async (path: string): Promise<string> => realpathSync(path);

function isDiskExecutable(statMode: number, trackedMode: number | undefined): boolean {
  return process.platform === 'win32' ? trackedMode === 0o100755 : (statMode & 0o111) !== 0;
}

function readLinkTarget(path: string): Buffer {
  return process.platform === 'win32' ? Buffer.from(readlinkSync(path).replaceAll('\\', '/')) : readlinkSync(path, 'buffer');
}

export function isUnsafeWindowsFilename(name: string): boolean {
  return /[\\~:*?"<>|\x00-\x1f]|[. ]$|^(?:\.git|con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[\d\u00b9\u00b2\u00b3])[. ]*(?:\.|$)/i.test(name);
}

export function isUnsafeWindowsEntry(name: string, mode = ''): boolean {
  return process.platform === 'win32' && (mode === '120000' || isUnsafeWindowsFilename(name));
}

type DirListings = Map<string, ReadonlyMap<string, boolean>>;

function needsNativePathLookup(
  worktreeRoot: string,
  relPath: string,
  listings: DirListings,
  unsupportedParentFiles: readonly string[] = [],
): boolean {
  let parent = worktreeRoot;
  try {
    const parts = relPath.split('/');
    for (const [depth, part] of parts.entries()) {
      let names = listings.get(parent);
      if (names === undefined) {
        names = new Map(readdirSync(parent, { withFileTypes: true }).map((entry) => [entry.name, entry.isDirectory()] as const));
        listings.set(parent, names);
      }
      const full = join(parent, part);
      const isDirectory = names.get(part);
      if (isDirectory === undefined) return lstatSync(full, { throwIfNoEntry: false }) !== undefined;
      if (depth < parts.length - 1 && (
        !isDirectory || lstatSync(join(full, '.git'), { throwIfNoEntry: false }) !== undefined
        || unsupportedParentFiles.some((name) => statSync(join(full, name), { throwIfNoEntry: false }) !== undefined)
      )) return true;
      parent = full;
    }
    return false;
  } catch {
    return true;
  }
}

function caseAliasFinder(trackedPaths: Iterable<string>): (relPath: string) => boolean {
  const fold = (name: string): string => name.toLowerCase().toUpperCase();
  const spellings = new Map<string, string | null>();
  for (const path of trackedPaths) {
    for (const name of [...parentsOf(path), path]) {
      const key = fold(name);
      const known = spellings.get(key);
      spellings.set(key, known === undefined || known === name ? name : null);
    }
  }
  return (relPath) => [...parentsOf(relPath), relPath].some((name) => {
    const known = spellings.get(fold(name));
    return known !== undefined && known !== name;
  });
}

function hasAttributesAbove(worktreeRoot: string, relPath: string): boolean {
  return relPath.split('/').some((_, depth, parts) => existsSync(join(worktreeRoot, ...parts.slice(0, depth), '.gitattributes')));
}

function needsWindowsAttributes(dirs: LocalGitDirs, worktreeRoot: string, targets: readonly string[], tracked: readonly string[] = []): boolean {
  return process.platform === 'win32' && (!inspectWorktreeConfigSafetySync(dirs, ambientEnv(), true).safeForCleanCheck
    || tracked.some((path) => basename(path) === '.gitattributes') || targets.some((path) => hasAttributesAbove(worktreeRoot, path)));
}

function isUnsafeWindowsWorktree(cwd: string): boolean {
  const dirs = resolveLocalGitDirsSync(cwd);
  const modes = readWindowsTrackedModes(cwd);
  return process.platform === 'win32' && (dirs === undefined || modes === undefined || needsWindowsAttributes(dirs, cwd, [...modes.keys()], [...modes.keys()])
    || [...modes].some(([path, mode]) => mode === 0o120000 || path.split('/').some((name) => isUnsafeWindowsEntry(name))));
}

function computeDiskTreeOid(dirPath: string, prefix: string, isRoot: boolean, state: DiskTreeWalkState): Buffer | null {
  let entries;
  try {
    entries = readdirSync(dirPath, { withFileTypes: true });
  } catch {
    state.aborted = true;
    return null;
  }
  const items: { readonly sortKey: Buffer; readonly record: Buffer }[] = [];
  for (const entry of entries) {
    const name = entry.name;
    if (isRoot && name === '.git') continue;
    if (name === '.git' || name === '.gitignore' || name === '.gitattributes' || name.includes('\0') || name !== name.normalize('NFC')) {
      state.aborted = true;
      return null;
    }
    if (entry.isSymbolicLink()) {
      state.aborted = true;
      return null;
    }
    const full = join(dirPath, name);
    const relPath = prefix === '' ? name : `${prefix}/${name}`;
    if (entry.isDirectory()) {
      const childOid = computeDiskTreeOid(full, relPath, false, state);
      if (state.aborted) return null;
      if (childOid === null) continue;
      items.push({
        sortKey: Buffer.from(`${name}/`, 'utf8'),
        record: Buffer.concat([Buffer.from(`40000 ${name}\0`, 'utf8'), childOid]),
      });
    } else if (entry.isFile()) {
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (st === undefined || !st.isFile() || st.isSymbolicLink()) {
        state.aborted = true;
        return null;
      }
      state.filesSeen += 1;
      if (state.filesSeen > 64 || st.size > 524_288 || (!state.tracked.has(relPath) && state.rejectsUntracked())) {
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
      const execBit = isDiskExecutable(st.mode, state.tracked.get(relPath)?.mode);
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
  dirs: LocalGitDirs,
  env: NodeJS.ProcessEnv,
): Promise<{ readonly safeForCleanCheck: boolean; readonly safeForUntrackedList: boolean }> {
  return Promise.resolve(inspectWorktreeConfigSafetySync(dirs, env));
}

function inspectSmallWorktreeDiskAndIndexSync(worktreeRoot: string): {
  readonly dirs: LocalGitDirs;
  readonly diskTreeHex: string;
  readonly diskFiles: ReadonlyMap<string, DiskFileEntry>;
  readonly indexEntries: ReadonlyMap<string, DiskFileEntry>;
  readonly indexMatchesDisk: boolean;
  readonly safeForUntrackedList: boolean;
} | undefined {
  const dirs = resolveLocalGitDirsSync(worktreeRoot);
  if (dirs === undefined) return undefined;
  const env = ambientEnv();
  const freshConfig = trackConfigRead(dirs.commonDir);
  const safety = inspectWorktreeConfigSafetySync(dirs, env);
  if (!safety.safeForCleanCheck) return undefined;
  const indexPath = env.GIT_INDEX_FILE !== undefined ? resolve(worktreeRoot, env.GIT_INDEX_FILE) : join(dirs.gitDir, 'index');
  let rawIndex: Buffer | null = null;
  try {
    rawIndex = readFileSync(indexPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') return undefined;
  }
  const indexEntries = rawIndex === null ? new Map<string, DiskFileEntry>() : parseDircV2RegularEntries(rawIndex);
  if (indexEntries === undefined) return undefined;
  const state: DiskTreeWalkState = {
    filesSeen: 0,
    aborted: false,
    files: new Map(),
    tracked: indexEntries,
    rejectsUntracked: once(() => !safety.safeForUntrackedList || localExcludesMayApply(dirs, freshConfig())),
  };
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
    get safeForUntrackedList(): boolean { return safety.safeForUntrackedList; },
  };
}

async function inspectSmallWorktreeDiskAndIndex(worktreeRoot: string) {
  return inspectSmallWorktreeDiskAndIndexSync(worktreeRoot);
}

export async function tryMatchHeadTreeOnDisk(worktreeRoot: string): Promise<string | undefined> {
  const headSha = tryResolveLooseCommitSync(worktreeRoot, 'HEAD');
  if (typeof headSha !== 'string') return undefined;
  const headTreeSha = tryReadLooseCommitTreeSync(worktreeRoot, headSha);
  if (headTreeSha === undefined) return undefined;
  const inspected = inspectSmallWorktreeDiskAndIndexSync(worktreeRoot);
  if (inspected === undefined) return undefined;
  return inspected.diskTreeHex === headTreeSha ? headTreeSha : undefined;
}

export function tryIsWorktreeCleanAtCommitSync(worktreeRoot: string, commitSha: string): boolean | undefined {
  const headSha = tryResolveLooseCommitSync(worktreeRoot, 'HEAD');
  if (typeof headSha !== 'string') return undefined;
  if (headSha !== commitSha) return false;
  const commitTreeSha = tryReadLooseCommitTreeSync(worktreeRoot, commitSha);
  if (commitTreeSha === undefined) return undefined;
  const inspected = inspectSmallWorktreeDiskAndIndexSync(worktreeRoot);
  if (inspected === undefined) return undefined;
  return inspected.indexMatchesDisk && inspected.diskTreeHex === commitTreeSha;
}

export function tryIsWorktreeCleanAtHeadSync(worktreeRoot: string): boolean | undefined {
  const headSha = tryResolveLooseCommitSync(worktreeRoot, 'HEAD');
  if (typeof headSha !== 'string') return undefined;
  return tryIsWorktreeCleanAtCommitSync(worktreeRoot, headSha);
}

export async function tryIsWorktreeCleanAtCommit(worktreeRoot: string, commitSha: string): Promise<boolean | undefined> {
  return tryIsWorktreeCleanAtCommitSync(worktreeRoot, commitSha);
}

export async function tryIsWorktreeCleanAtHead(worktreeRoot: string): Promise<boolean | undefined> {
  return tryIsWorktreeCleanAtHeadSync(worktreeRoot);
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
  if (mode === 'tracked' && isSystemGitActive() && !hasGitEnvOverride()) {
    const env = ambientEnv();
    if (!env.GIT_INDEX_FILE) {
      const dirs = resolveLocalGitDirsSync(worktreeRoot);
      if (dirs !== undefined) {
        const cachedRoot = syncTurnWorktreeRootCache.get(worktreeRoot);
        let canonicalRoot: string | undefined = typeof cachedRoot === 'string' ? cachedRoot : undefined;
        if (canonicalRoot === undefined) {
          try { canonicalRoot = realpathSync(worktreeRoot); } catch {}
        }
        const isRoot = canonicalRoot !== undefined && (
          dirs.gitDir === dirs.commonDir
            ? dirname(dirs.commonDir) === canonicalRoot
            : (canonicalRoot === worktreeRoot || lstatSync(join(canonicalRoot, '.git'), { throwIfNoEntry: false })?.isFile() === true)
        );
        const commonState = isRoot ? getSyncTurnCommonDirState(dirs.commonDir) : undefined;
        const checkSparse = !(env.GIT_CONFIG_GLOBAL === '/dev/null' && env.GIT_CONFIG_NOSYSTEM === '1' && !/sparsecheckout/i.test(commonState?.rawConfig ?? ''));
        if (
          isRoot
          && (!checkSparse || ((dirs.gitDir !== dirs.commonDir || commonState?.hasInfoDir === true)
            ? statSync(join(dirs.gitDir, 'info', 'sparse-checkout'), { throwIfNoEntry: false }) === undefined
            : true))
          && commonState?.objectFormat === 'sha1'
        ) {
          const indexPath = join(dirs.gitDir, 'index');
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
          } catch (err) {
            if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return [];
          }
        }
      }
    }
  }
  const inspected = await inspectSmallWorktreeDiskAndIndex(worktreeRoot);
  if (inspected === undefined) {
    if (mode === 'cached-and-others') return tryListCachedAndOthersFallbackSync(worktreeRoot, false);
    if (mode === 'untracked') return tryListCachedAndOthersFallbackSync(worktreeRoot, true);
    return undefined;
  }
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
  const objectsDir = join(commonDir, 'objects');
  const bucketDir = join(objectsDir, oidHex.slice(0, 2));
  const dest = join(bucketDir, oidHex.slice(2));
  scheduleSyncTurnGitCacheClear();
  if (syncTurnLooseObjectCache.get(dest)?.data.equals(payload)) return;
  const cacheable = payload.length <= 524_288;
  const maxCompressed = payload.length * 2 + 1024;
  const inflateOptions = { maxOutputLength: payload.length };
  const readExisting = (): Buffer | undefined => {
    if (cacheable) return tryReadLooseObjectFromDirs([objectsDir], oidHex, maxCompressed, inflateOptions);
    const st = statSync(dest, { throwIfNoEntry: false });
    if (!st?.isFile() || st.size > maxCompressed) return undefined;
    return inflateSync(readFileSync(dest), inflateOptions);
  };
  if (looseObjectCache.has(dest) && readExisting()?.equals(payload)) return;
  const deflated = deflateSync(payload);
  const createOrVerify = (): void => {
    try {
      writeFileSync(dest, deflated, { flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== 'EEXIST') throw error;
      if (readExisting()?.equals(payload)) return;
      throw error;
    }
    if (cacheable) syncTurnLooseObjectCache.set(dest, { compressedSize: deflated.length, data: payload });
  };
  try {
    createOrVerify();
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') throw error;
    mkdirSync(bucketDir, { recursive: true });
    createOrVerify();
  }
}

function readOptionalIndexSync(indexPath: string): Buffer | null | undefined {
  try {
    return readFileSync(indexPath);
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return null;
    return undefined;
  }
}

async function tryWriteDiskTree(
  worktreeRoot: string,
  indexOutPath?: string,
): Promise<string | undefined> {
  if (!isSystemGitActive()) return undefined;
  const dirs = await resolveLocalGitDirs(worktreeRoot);
  if (dirs === undefined) return undefined;
  const freshConfig = trackConfigRead(dirs.commonDir);
  const localCfg = getSyncTurnCommonDirState(dirs.commonDir).rawConfig;
  if (localCfg === '' || /^\s*objectformat\s*=(?!\s*sha1[ \t]*$)/im.test(localCfg)) return undefined;
  const safety = inspectWorktreeConfigSafetySync(dirs, ambientEnv());
  if (!safety.safeForCleanCheck || !safety.safeForUntrackedList) return undefined;
  const rawIndex = readOptionalIndexSync(join(dirs.gitDir, 'index'));
  if (rawIndex === undefined) return undefined;
  return tryWriteExtendedSnapshotTreeAndIndexSync(worktreeRoot, dirs, localCfg, rawIndex, indexOutPath, freshConfig());
}

export async function tryWriteSnapshotTreeInProcess(worktreeRoot: string): Promise<string | undefined> {
  return tryWriteDiskTree(worktreeRoot);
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
  allowGitlinks = false,
  pendingTree?: Buffer,
): Map<string, { readonly mode: string; readonly oid: string }> | undefined {
  const raw = pendingTree ?? tryReadLooseObjectFromDirs(objectsDirs, treeOid, 262_144);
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
    if (rawMode === '160000' && !allowGitlinks) return undefined;
    const mode = rawMode === '40000' || rawMode === '040000' ? '040000' : rawMode;
    if (mode !== '040000' && mode !== '100644' && mode !== '100755' && mode !== '120000' && mode !== '160000') return undefined;
    const nameBytes = raw.subarray(sp + 1, entryNul);
    if (!allowControlChars) {
      for (const byte of nameBytes) {
        if (byte < 0x20 || byte === 0x7f) return undefined;
      }
    }
    const name = nameBytes.toString('utf8');
    if (name.includes('\ufffd') || (!allowControlChars && name !== name.normalize('NFC'))) return undefined;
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
  options?: { readonly allowGitlinks?: boolean },
): Promise<readonly LooseRawDiffEntry[] | undefined> {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(baseCommitSha) || targetTreeOrCommitSha.length !== baseCommitSha.length || !/^[0-9a-f]+$/.test(targetTreeOrCommitSha)) {
    return undefined;
  }
  const allowGitlinks = options?.allowGitlinks === true;
  const dirs = await resolveLocalGitDirs(worktreeRoot);
  if (dirs === undefined) return undefined;
  if (hasReplaceRefsSync(dirs.commonDir)) return undefined;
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
  const zeroOid = '0'.repeat(baseCommitSha.length);
  const out: LooseRawDiffEntry[] = [];
  let visited = 0;
  const collectSide = (treeOid: string, prefix: string, side: 'A' | 'D'): boolean => {
    visited += 1;
    if (visited > 128 || out.length > 64) return false;
    const map = parseLooseTreeMapInDirs(objectsDirs, treeOid, true, allowGitlinks);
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
    const mapA = parseLooseTreeMapInDirs(objectsDirs, oidA, true, allowGitlinks);
    const mapB = parseLooseTreeMapInDirs(objectsDirs, oidB, true, allowGitlinks);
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
  if (hasReplaceRefsSync(dirs.commonDir)) return undefined;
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
  if (hasReplaceRefsSync(dirs.commonDir)) return undefined;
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
    if (oldBytes.subarray(0, 8000).includes(0) || newBytes.subarray(0, 8000).includes(0)) {
      continue;
    }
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

export function computeSmallExactDiffHunks(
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
  const m = endOld - prefix + 1;
  const n = endNew - prefix + 1;
  if (m === 0 && n === 0) return [];
  if (m > 256 || n > 256) return undefined;
  const width = n + 1;
  const dp = new Uint16Array((m + 1) * width);
  for (let i = m - 1; i >= 0; i--) {
    const oldLine = oldLines[prefix + i];
    for (let j = n - 1; j >= 0; j--) {
      dp[i * width + j] = oldLine === newLines[prefix + j]
        ? (dp[(i + 1) * width + (j + 1)] ?? 0) + 1
        : Math.max(dp[(i + 1) * width + j] ?? 0, dp[i * width + (j + 1)] ?? 0);
    }
  }
  const matched: { readonly o: number; readonly n: number }[] = [];
  let oi = 0;
  let nj = 0;
  while (oi < m && nj < n) {
    if (oldLines[prefix + oi] === newLines[prefix + nj]) {
      matched.push({ o: oi, n: nj });
      oi += 1;
      nj += 1;
    } else if ((dp[oi * width + (nj + 1)] ?? 0) >= (dp[(oi + 1) * width + nj] ?? 0)) {
      nj += 1;
    } else {
      oi += 1;
    }
  }
  const hunks: UniqueAnchorDiffHunk[] = [];
  let prevO = -1;
  let prevN = -1;
  for (let k = 0; k <= matched.length; k++) {
    const anchor = matched[k];
    const curO = anchor !== undefined ? anchor.o : m;
    const curN = anchor !== undefined ? anchor.n : n;
    const oStart = prevO + 1;
    const nStart = prevN + 1;
    const oLen = curO - oStart;
    const nLen = curN - nStart;
    prevO = curO;
    prevN = curN;
    if (oLen === 0 && nLen === 0) continue;
    hunks.push({ oldIndex: prefix + oStart, oldCount: oLen, newIndex: prefix + nStart, newCount: nLen });
  }
  return hunks;
}

function splitLatin1Lines(buf: Buffer): string[] {
  if (buf.length === 0) return [];
  const raw = buf.toString('latin1');
  return raw.match(/[^\n]*\n|[^\n]+/g) ?? [];
}

async function tryComputeSmallDirtyScope(
  worktreeRoot: string,
  baseRef: string,
  baseSha: string,
  baseTree: string,
  inspected: NonNullable<Awaited<ReturnType<typeof inspectSmallWorktreeDiskAndIndex>>>,
): Promise<ChangedScope | undefined> {
  if (!inspected.safeForUntrackedList) return undefined;
  if (hasReplaceRefsSync(inspected.dirs.commonDir)) return undefined;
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
    const oldLines = splitLatin1Lines(oldBytes);
    const newLines = splitLatin1Lines(newBytes);
    const hunks = computeUniqueAnchorDiffHunks(oldLines, newLines) ?? computeSmallExactDiffHunks(oldLines, newLines);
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
  if (inspected === undefined && baseTree !== undefined) {
    const filteredDirty = tryComputeSimpleFilteredDirtyScopeSync(worktreeRoot, baseRef, baseSha, baseTree);
    if (filteredDirty !== undefined) return filteredDirty;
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
  if (hasReplaceRefsSync(inspected.dirs.commonDir)) return undefined;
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
  clearSyncTurnGitCache();
  if (/^[0-9a-f]{40}$/.test(baseSha)) {
    const [headSha, inspected] = await Promise.all([
      tryResolveLooseCommit(worktreeRoot, 'HEAD'),
      inspectSmallWorktreeDiskAndIndex(worktreeRoot),
    ]);
    if (typeof headSha === 'string' && inspected !== undefined && inspected.safeForUntrackedList
      && !hasReplaceRefsSync(inspected.dirs.commonDir)) {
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
  return readModelTriggerPaths(worktreeRoot, baseSha, (args) => execGit(worktreeRoot, args));
}

async function isUnbornHead(worktreeRoot: string, readGit: (args: readonly string[]) => Promise<string>): Promise<boolean> {
  const dirs = resolveLocalGitDirsSync(worktreeRoot);
  const branchRef = await tryResolveSymbolicRef(worktreeRoot);
  if (dirs === undefined || typeof branchRef !== 'string' || !tryCheckGitRefFormat(branchRef)) return false;
  if (statSync(join(dirs.commonDir, branchRef), { throwIfNoEntry: false })?.isFile()) return false;
  return (await readGit(['for-each-ref', '--format=%(refname)', '--', branchRef])) === '';
}

export async function readModelTriggerPaths(
  worktreeRoot: string,
  baseSha: string,
  readGit: (args: readonly string[]) => Promise<string>,
): Promise<readonly string[]> {
  const nameDiff = ['-c', 'diff.autoRefreshIndex=false', 'diff', '--name-only', '--no-renames', '--no-ext-diff', '-z'];
  const headQueries = await isUnbornHead(worktreeRoot, readGit)
    ? [[...nameDiff, '--cached', baseSha, '--']]
    : [[...nameDiff, `${baseSha}..HEAD`, '--'], [...nameDiff, '--cached', 'HEAD', '--']];
  const outputs = await Promise.all([
    ...headQueries,
    [...nameDiff, '--'],
    ['ls-files', '--others', '--exclude-standard', '-z'],
  ].map((args) => readGit(args)));
  return [...new Set(outputs.flatMap((output) => output.split('\0').filter(Boolean)))].sort();
}

const trustedSystemGitDirs: ReadonlySet<string> = new Set(['/usr/bin', '/bin', '/usr/local/bin', '/opt/homebrew/bin']);
const gitRealpathMemo = new Map<string, { readonly ino: number; readonly mtimeMs: number; readonly resolved: string }>();

function resolveGitBinaryInfo(rawPath: string | undefined): { readonly candidate: string; readonly resolved: string } | undefined {
  if (!rawPath) return undefined;
  const turnHit = syncTurnGitBinaryCache.get(rawPath);
  if (turnHit !== undefined) return turnHit ?? undefined;
  scheduleSyncTurnGitCacheClear();
  for (const candidate of pathCandidates(rawPath, 'git')) {
    const st = statSync(candidate, { throwIfNoEntry: false });
    if (process.platform === 'win32' && st === undefined && initialSystemGitInfo !== undefined && trustedSystemGitDirs.has(dirname(candidate))) return initialSystemGitInfo;
    if (st?.isFile() && (process.platform === 'win32' || (st.mode & 0o111) !== 0)) {
      const cached = gitRealpathMemo.get(candidate);
      if (cached !== undefined && cached.ino === st.ino && cached.mtimeMs === st.mtimeMs) {
        const result = { candidate, resolved: cached.resolved };
        syncTurnGitBinaryCache.set(rawPath, result);
        return result;
      }
      try {
        const resolved = realpathSync(candidate);
        if (gitRealpathMemo.size > 256) gitRealpathMemo.clear();
        gitRealpathMemo.set(candidate, { ino: st.ino, mtimeMs: st.mtimeMs, resolved });
        const result = { candidate, resolved };
        syncTurnGitBinaryCache.set(rawPath, result);
        return result;
      } catch {
        const result = { candidate, resolved: candidate };
        syncTurnGitBinaryCache.set(rawPath, result);
        return result;
      }
    }
  }
  syncTurnGitBinaryCache.set(rawPath, null);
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
let initialSystemGitInfo: ReturnType<typeof resolveGitBinaryInfo>;
initialSystemGitInfo = resolveGitBinaryInfo(initialSystemPath);
const initialSystemGitBinary = initialSystemGitInfo?.resolved;
const nodeExecDirPrefix = `${dirname(process.execPath)}${delimiter}`;
const nodePrefixedMatchesSystem = initialSystemPath !== undefined
  && initialSystemGitBinary !== undefined
  && !pathCandidates(dirname(process.execPath), 'git').some((git) => statSync(git, { throwIfNoEntry: false })?.isFile());

export function resolvedInitialSystemGitPath(): string | undefined {
  return initialSystemGitInfo?.candidate;
}

const initialSystemPathTail = initialSystemPath !== undefined && initialSystemPath !== ''
  ? `${delimiter}${initialSystemPath}`
  : undefined;

export function prefersNativeGit(): boolean {
  return ambientEnv().SVEGA_NATIVE_GIT === '1' || process.env.SVEGA_NATIVE_GIT === '1';
}

export function isSystemGitActive(): boolean {
  if (prefersNativeGit()) return false;
  let activePath = ambientEnv().PATH ?? (process.platform === 'win32' ? ambientEnv().Path : undefined);
  if (nodePrefixedMatchesSystem && activePath !== undefined) {
    while (activePath.startsWith(nodeExecDirPrefix)) {
      activePath = activePath.slice(nodeExecDirPrefix.length);
    }
  }
  if (initialSystemGitInfo !== undefined && activePath === initialSystemPath) return true;
  if (
    initialSystemGitInfo !== undefined
    && initialSystemPathTail !== undefined
    && activePath !== undefined
    && activePath.endsWith(initialSystemPathTail)
  ) {
    const turnHit = syncTurnGitBinaryCache.get(activePath);
    if (turnHit !== undefined) {
      if (turnHit === null) return false;
      if (initialSystemGitBinary !== undefined && turnHit.resolved === initialSystemGitBinary) return true;
      return trustedSystemGitDirs.has(dirname(turnHit.candidate))
        && /^(?:\/usr\/|\/bin\/|\/opt\/homebrew\/|\/Library\/|\/Applications\/)/.test(turnHit.resolved);
    }
    const prefix = activePath.slice(0, activePath.length - initialSystemPathTail.length);
    const prefixHit = resolveGitBinaryInfo(prefix);
    if (prefixHit === undefined) {
      scheduleSyncTurnGitCacheClear();
      syncTurnGitBinaryCache.set(activePath, initialSystemGitInfo);
      return true;
    }
    syncTurnGitBinaryCache.set(activePath, prefixHit);
    if (initialSystemGitBinary !== undefined && prefixHit.resolved === initialSystemGitBinary) return true;
    return trustedSystemGitDirs.has(dirname(prefixHit.candidate))
      && /^(?:\/usr\/|\/bin\/|\/opt\/homebrew\/|\/Library\/|\/Applications\/)/.test(prefixHit.resolved);
  }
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
      if (oldBytes.length > 8000 || newBytes.length > 8000) return undefined;
      if (oldBytes.includes(0) || newBytes.includes(0)) {
        const hash = createHash('sha1');
        hash.update(stripPatchIdWhitespace(`diff --git ${quotedA} ${quotedB}`));
        hash.update(entry.oldBlob);
        hash.update(entry.newBlob);
        addPatchIdCarry(sum, hash.digest());
        addPatchIdCarry(sum, createHash('sha1').digest());
        continue;
      }
      const oldLines = splitExactDiffLines(oldBytes);
      const newLines = splitExactDiffLines(newBytes);
      if (oldLines === undefined || newLines === undefined) return undefined;
      const rawHunks = computeUniqueAnchorDiffHunks(oldLines, newLines);
      if (rawHunks === undefined || rawHunks.length === 0) return undefined;
      let gStart = 0;
      while (gStart < rawHunks.length) {
        let gEnd = gStart;
        while (gEnd + 1 < rawHunks.length) {
          const curH = rawHunks[gEnd];
          const nextH = rawHunks[gEnd + 1];
          if (curH === undefined || nextH === undefined) break;
          if (nextH.oldIndex - (curH.oldIndex + curH.oldCount) > 6) break;
          gEnd += 1;
        }
        const firstH = rawHunks[gStart];
        const lastH = rawHunks[gEnd];
        if (firstH === undefined || lastH === undefined) return undefined;
        const hash = createHash('sha1');
        if (gStart === 0) {
          hash.update(stripPatchIdWhitespace(`diff --git ${quotedA} ${quotedB}`));
          hash.update(stripPatchIdWhitespace(`--- ${quotedA}`));
          hash.update(stripPatchIdWhitespace(`+++ ${quotedB}`));
        }
        for (let i = Math.max(0, firstH.oldIndex - 3); i < firstH.oldIndex; i++) {
          hash.update(stripPatchIdWhitespace(oldLines[i] ?? ''));
        }
        for (let s = gStart; s <= gEnd; s++) {
          const h = rawHunks[s];
          if (h === undefined) return undefined;
          if (s > gStart) {
            const prevH = rawHunks[s - 1];
            if (prevH === undefined) return undefined;
            for (let i = prevH.oldIndex + prevH.oldCount; i < h.oldIndex; i++) {
              hash.update(stripPatchIdWhitespace(oldLines[i] ?? ''));
            }
          }
          for (let i = h.oldIndex; i < h.oldIndex + h.oldCount; i++) {
            hash.update(`-${stripPatchIdWhitespace(oldLines[i] ?? '')}`);
          }
          for (let j = h.newIndex; j < h.newIndex + h.newCount; j++) {
            hash.update(`+${stripPatchIdWhitespace(newLines[j] ?? '')}`);
          }
        }
        const endAfter = lastH.oldIndex + lastH.oldCount;
        for (let i = endAfter; i < Math.min(oldLines.length, endAfter + 3); i++) {
          hash.update(stripPatchIdWhitespace(oldLines[i] ?? ''));
        }
        addPatchIdCarry(sum, hash.digest());
        gStart = gEnd + 1;
      }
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
  if (hasPackedRefsTurnSync(dirs.commonDir)) return undefined;
  const cfg = getSyncTurnCommonDirState(dirs.commonDir).rawConfig;
  if (cfg === '' || /\[(?:include|includeIf)\b/i.test(cfg) || !/^\s*bare\s*=\s*false\s*$/im.test(cfg)) return undefined;
  let primaryRoot: string;
  try {
    primaryRoot = realpathSync(dirname(dirs.commonDir));
  } catch {
    return undefined;
  }
  const parseHeadSync = (headFile: string): { readonly headSha: string; readonly branchRef: string | null } | undefined => {
    let raw: string;
    try {
      raw = readFileSync(headFile, 'utf8');
    } catch {
      return undefined;
    }
    const trimmed = raw.replace(/\r?\n$/, '');
    if (trimmed.startsWith('ref: ')) {
      const ref = trimmed.slice('ref: '.length);
      if (!ref.startsWith('refs/heads/') || ref.includes('..')) return undefined;
      let sha: string;
      try {
        sha = readFileSync(join(dirs.commonDir, ref), 'utf8').replace(/\r?\n$/, '');
      } catch {
        return undefined;
      }
      if (!/^[0-9a-f]{40}$/.test(sha)) return undefined;
      return { headSha: sha, branchRef: ref };
    }
    return /^[0-9a-f]{40}$/.test(trimmed) ? { headSha: trimmed, branchRef: null } : undefined;
  };
  const primaryHead = parseHeadSync(join(dirs.commonDir, 'HEAD'));
  if (primaryHead === undefined) return undefined;
  const linked: FastWorktreeRecord[] = [];
  const wtBase = join(dirs.commonDir, 'worktrees');
  if (statSync(wtBase, { throwIfNoEntry: false })?.isDirectory()) {
    let entries;
    try {
      entries = readdirSync(wtBase, { withFileTypes: true });
    } catch {
      return undefined;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) return undefined;
      const adminDir = join(wtBase, entry.name);
      if (statSync(join(adminDir, 'locked'), { throwIfNoEntry: false }) !== undefined) return undefined;
      let commondirRaw: string;
      try {
        commondirRaw = readFileSync(join(adminDir, 'commondir'), 'utf8').replace(/\r?\n$/, '');
      } catch {
        return undefined;
      }
      const resolvedCommon = commondirRaw === '../..'
        ? dirs.commonDir
        : (() => { try { return realpathSync(resolve(adminDir, commondirRaw)); } catch { return undefined; } })();
      if (resolvedCommon !== dirs.commonDir) return undefined;
      let gitdirRaw: string;
      try {
        gitdirRaw = readFileSync(join(adminDir, 'gitdir'), 'utf8').replace(/\r?\n$/, '');
      } catch {
        return undefined;
      }
      if (!gitdirRaw) return undefined;
      const dotGitTarget = resolve(adminDir, gitdirRaw);
      if (basename(dotGitTarget) !== '.git' || !statSync(dotGitTarget, { throwIfNoEntry: false })?.isFile()) return undefined;
      let wtRoot: string;
      try {
        wtRoot = realpathSync(dirname(dotGitTarget));
      } catch {
        return undefined;
      }
      const wtHead = parseHeadSync(join(adminDir, 'HEAD'));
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

interface LinkedTreePlan {
  readonly dirsToCreate: readonly string[];
  readonly pendingFiles: readonly {
    readonly relPath: string;
    readonly pathBuf: Buffer;
    readonly mode: 0o100644 | 0o100755 | 0o120000;
    readonly oidBuf: Buffer;
    readonly bytes: Buffer;
  }[];
}

function readLinkedTreePlan(commonDir: string, commitSha: string): LinkedTreePlan | undefined {
  const objectsDirs = resolveObjectsDirs(commonDir);
  if (objectsDirs === undefined) return undefined;
  const treeSha = readLooseCommitTreeInDirs(objectsDirs, commitSha);
  if (treeSha === undefined) return undefined;
  const pendingFiles: LinkedTreePlan['pendingFiles'][number][] = [];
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
        if (b < 0x20 || b === 0x7f || b === 0x2f) return false;
      }
      const name = nameBytes.toString('utf8');
      if (name.includes('\ufffd') || name === '.' || name === '..' || name === '.git' || name === '.gitignore' || name === '.gitattributes') return false;
      if (isUnsafeWindowsEntry(name, mode)) return false;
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
      } else if (mode === '100644' || mode === '100755' || mode === '120000') {
        if (pendingFiles.length >= 64) return false;
        const bytes = readLooseBlobBytesInDirs(objectsDirs, oidHex, 262_144);
        if (bytes === undefined || bytes.length > 524_288) return false;
        if (mode === '120000' && (bytes.length === 0 || bytes.includes(0))) return false;
        pendingFiles.push({
          relPath: rel,
          pathBuf: Buffer.from(rel, 'utf8'),
          mode: mode === '120000' ? 0o120000 : (mode === '100755' ? 0o100755 : 0o100644),
          oidBuf,
          bytes,
        });
      } else {
        return false;
      }
    }
    return true;
  };
  if (!walk(treeSha, '')) return undefined;
  pendingFiles.sort((a, b) => Buffer.compare(a.pathBuf, b.pathBuf));
  return { dirsToCreate, pendingFiles };
}

type OwnedMode = LinkedTreePlan['pendingFiles'][number]['mode'] | 0o100666 | 0o40000;

interface OwnedPath {
  readonly path: string;
  readonly spelling: string;
  readonly mode: OwnedMode;
  readonly bytes: Buffer;
  readonly node: BigIntStats;
  complete: boolean;
}

function isSameNode(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function holdsOwned(entry: OwnedPath, path = entry.path): boolean {
  const node = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (node === undefined || !isSameNode(node, entry.node)) return false;
  if (entry.mode === 0o40000) return node.isDirectory();
  const bytes = node.isSymbolicLink() ? readLinkTarget(path) : readFileSync(path);
  return bytes.equals(entry.complete ? entry.bytes : entry.bytes.subarray(0, bytes.length));
}

function releaseOwned(owned: readonly OwnedPath[]): void {
  const directories = owned.filter((entry) => entry.mode === 0o40000);
  for (const entry of owned.toReversed()) {
    try {
      const parents = directories.filter((directory) => entry.path.startsWith(`${directory.path}${sep}`));
      if (!parents.every((parent) => holdsOwned(parent)) || !holdsOwned(entry)) continue;
      if (entry.mode === 0o40000) rmdirSync(entry.path);
      else unlinkSync(entry.path);
    } catch {}
  }
}

function writeOwnedFile(owned: OwnedPath[], file: Omit<OwnedPath, 'node' | 'complete'>): BigIntStats {
  const fd = openSync(file.path, 'wx', file.mode & 0o777);
  try {
    const entry: OwnedPath = { ...file, node: fstatSync(fd, { bigint: true }), complete: false };
    owned.push(entry);
    writeFileSync(fd, file.bytes);
    entry.complete = true;
    return entry.node;
  } finally {
    closeSync(fd);
  }
}

function claimPath(owned: OwnedPath[], path: string, mode: OwnedMode, bytes: Buffer = Buffer.alloc(0)): BigIntStats {
  const target = { path, spelling: path.normalize('NFC'), mode, bytes };
  const twin = owned.find((entry) => entry.spelling === target.spelling);
  if (twin?.mode === mode && twin.bytes.equals(bytes) && holdsOwned(twin, path)) return lstatSync(path, { bigint: true });
  if (mode === 0o40000 || mode === 0o120000) {
    if (mode === 0o40000) mkdirSync(path);
    else symlinkSync(bytes, path);
    const node = lstatSync(path, { bigint: true });
    const intact = mode === 0o40000
      ? node.isDirectory() && readdirSync(path).length === 0
      : node.isSymbolicLink() && readLinkTarget(path).equals(bytes);
    if (!intact) throw new Error(`Another writer replaced ${path}`);
    owned.push({ ...target, node, complete: true });
    return node;
  }
  const opened = writeOwnedFile(owned, target);
  const written = lstatSync(path, { bigint: true });
  if (!isSameNode(written, opened) || written.size !== BigInt(bytes.length)) throw new Error(`Another writer replaced ${path}`);
  return written;
}

class LinkedWorktreeWriteError extends Error {
  override readonly name = 'LinkedWorktreeWriteError';
}

function writeLinkedCheckout({ commonDir, worktreePath, branchRef, createBranch, commitSha, plan }: {
  readonly commonDir: string;
  readonly worktreePath: string;
  readonly branchRef: string | null;
  readonly createBranch: boolean;
  readonly commitSha: string;
  readonly plan: LinkedTreePlan;
}): boolean {
  if (userAttributesMayApply(worktreePath, commonDir)) return false;
  const owned: OwnedPath[] = [];
  const claimText = (path: string, text: string): BigIntStats => claimPath(owned, path, 0o100666, Buffer.from(text));
  const claimMissingDirectories = (path: string): void => {
    if (existsSync(path)) return;
    claimMissingDirectories(dirname(path));
    claimPath(owned, path, 0o40000);
  };
  try {
    const wtBase = join(commonDir, 'worktrees');
    const rawBaseId = basename(worktreePath).replace(/[^A-Za-z0-9._-]+/g, '-') || 'wt';
    let adminId = rawBaseId;
    let suffix = 1;
    while (existsSync(join(wtBase, adminId))) {
      adminId = `${rawBaseId}-${suffix++}`;
    }
    if (adminId.length > 255) return false;
    claimMissingDirectories(wtBase);
    claimMissingDirectories(dirname(worktreePath));
    const wtAdmin = join(wtBase, adminId);
    claimPath(owned, worktreePath, 0o40000);
    claimPath(owned, wtAdmin, 0o40000);
    if (branchRef !== null && createBranch) {
      const refPath = join(commonDir, branchRef);
      claimMissingDirectories(dirname(refPath));
      claimText(refPath, `${commitSha}\n`);
    }
    claimText(join(wtAdmin, 'gitdir'), `${join(worktreePath, '.git')}\n`);
    claimText(join(wtAdmin, 'commondir'), '../..\n');
    claimText(join(wtAdmin, 'HEAD'), branchRef === null ? `${commitSha}\n` : `ref: ${branchRef}\n`);
    claimText(join(worktreePath, '.git'), `gitdir: ${wtAdmin}\n`);
    const { dirsToCreate, pendingFiles } = plan;
    for (const path of dirsToCreate) claimPath(owned, join(worktreePath, path), 0o40000);
    const layout = [...owned];
    const entryBuffers = pendingFiles.map((file) => {
      const st = claimPath(owned, join(worktreePath, file.relPath), file.mode, file.bytes);
      return encodeStattedIndexEntry(st, file.mode, file.oidBuf, file.pathBuf, 20);
    });
    claimPath(owned, join(wtAdmin, 'index'), 0o100666, Buffer.concat(serializeIndexV2(entryBuffers, 'sha1')));
    if (!layout.every((entry) => holdsOwned(entry))) throw new Error(`Another writer changed ${worktreePath}`);
    return true;
  } catch (error) {
    releaseOwned(owned);
    clearSyncTurnGitCache();
    const reason = error instanceof Error ? error.message : String(error);
    throw new LinkedWorktreeWriteError(`Could not create the linked worktree at ${worktreePath}: ${reason}`, { cause: error });
  }
}

export async function tryAddLinkedWorktreeInProcess(
  repoRoot: string, worktreePath: string, branchName: string | null, baseSha: string, options?: { readonly existingBranch?: boolean },
): Promise<boolean> {
  return addLinkedWorktree(repoRoot, worktreePath, branchName, baseSha, options).catch((error: unknown) => {
    if (error instanceof LinkedWorktreeWriteError) throw error;
    return false;
  });
}

async function addLinkedWorktree(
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
  if (hasPackedRefsTurnSync(dirs.commonDir)) return false;
  const localCfg = await readFile(join(dirs.commonDir, 'config'), 'utf8').catch(() => '');
  if (localCfg === '' || unsafeLocalTreeConfig.test(localCfg)) return false;
  if (needsWindowsAttributes(dirs, repoRoot, [])) return false;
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
  const plan = readLinkedTreePlan(dirs.commonDir, targetCommitSha);
  if (plan === undefined) return false;
  const createBranch = options?.existingBranch !== true;
  const checkout = { commonDir: dirs.commonDir, worktreePath, branchRef, createBranch, commitSha: targetCommitSha, plan };
  if (!writeLinkedCheckout(checkout)) return false;
  clearSyncTurnGitCache();
  return true;
}

export function tryRemoveLinkedWorktreeSync(
  repoRoot: string,
  worktreePath: string,
  options: { readonly force: boolean; readonly forceDeleteBranch?: string },
): boolean {
  if (!isSystemGitActive() || hasGitEnvOverride() || !hasBenignGitConfigEnv(ambientEnv())) return false;
  let repoCanonical = repoRoot;
  try {
    repoCanonical = realpathSync(repoRoot);
  } catch {}
  const dirs = resolveLocalGitDirsSync(repoCanonical);
  if (dirs === undefined || basename(dirs.commonDir) !== '.git') return false;
  if (hasPackedRefsTurnSync(dirs.commonDir)) return false;
  const dotGitFile = join(worktreePath, '.git');
  if (!lstatSync(dotGitFile, { throwIfNoEntry: false })?.isFile()) return false;
  let dotGitRaw = '';
  try {
    dotGitRaw = readFileSync(dotGitFile, 'utf8');
  } catch {
    return false;
  }
  if (!dotGitRaw.startsWith('gitdir: ')) return false;
  const wtAdmin = resolve(worktreePath, dotGitRaw.slice('gitdir: '.length).replace(/\r?\n$/, ''));
  const wtBase = join(dirs.commonDir, 'worktrees');
  if (dirname(wtAdmin) !== wtBase || statSync(join(wtAdmin, 'locked'), { throwIfNoEntry: false }) !== undefined) return false;
  let adminGitdir = '';
  try {
    adminGitdir = readFileSync(join(wtAdmin, 'gitdir'), 'utf8').replace(/\r?\n$/, '');
  } catch {
    return false;
  }
  if (resolve(wtAdmin, adminGitdir) !== dotGitFile) return false;
  if (!options.force) {
    if (tryIsWorktreeCleanAtHeadSync(worktreePath) !== true) return false;
  }
  localGitDirsCache.delete(dotGitFile);
  clearSyncTurnGitCache();
  rmSync(worktreePath, { recursive: true, force: true });
  rmSync(wtAdmin, { recursive: true, force: true });
  if (options.forceDeleteBranch !== undefined && isSimpleValidBranchName(options.forceDeleteBranch)) {
    const targetRef = `refs/heads/${options.forceDeleteBranch}`;
    const expectedHead = `ref: ${targetRef}`;
    const readHead = (p: string): string | undefined => {
      try {
        return readFileSync(p, 'utf8').replace(/\r?\n$/, '');
      } catch {
        return undefined;
      }
    };
    let stillCheckedOut = readHead(join(dirs.commonDir, 'HEAD')) === expectedHead;
    if (!stillCheckedOut) {
      let wtNames: string[] = [];
      try {
        wtNames = readdirSync(wtBase);
      } catch {}
      for (const wtName of wtNames) {
        if (readHead(join(wtBase, wtName, 'HEAD')) === expectedHead) {
          stillCheckedOut = true;
          break;
        }
      }
    }
    if (!stillCheckedOut) {
      rmSync(join(dirs.commonDir, targetRef), { force: true });
      rmSync(join(dirs.commonDir, 'logs', targetRef), { force: true });
    }
  }
  return true;
}

export async function tryRemoveLinkedWorktreeInProcess(
  repoRoot: string,
  worktreePath: string,
  options: { readonly force: boolean; readonly forceDeleteBranch?: string },
): Promise<boolean> {
  return tryRemoveLinkedWorktreeSync(repoRoot, worktreePath, options);
}

export async function trySafeDeleteLooseBranchInProcess(
  repoRoot: string,
  branch: string,
): Promise<boolean> {
  if (!isSystemGitActive() || hasGitEnvOverride() || !hasBenignGitConfigEnv(ambientEnv())) return false;
  if (!isSimpleValidBranchName(branch)) return false;
  const dirs = await resolveLocalGitDirs(repoRoot);
  if (dirs === undefined || basename(dirs.commonDir) !== '.git') return false;
  if (hasPackedRefsTurnSync(dirs.commonDir)) return false;
  const commonState = getSyncTurnCommonDirState(dirs.commonDir);
  if (commonState.rawConfig === '' || commonState.rawConfig.includes(`branch "${branch}"`)) return false;
  const targetRef = `refs/heads/${branch}`;
  const branchSha = await tryResolveLooseCommit(repoRoot, targetRef);
  if (branchSha === null) return true;
  if (typeof branchSha !== 'string') return false;
  const headSha = await tryResolveLooseCommit(repoRoot, 'HEAD');
  if (typeof headSha !== 'string') return false;
  if (await tryIsLooseCommitAncestor(repoRoot, branchSha, headSha) !== true) return false;
  const remaining = await tryListWorktreeRecordsFast(repoRoot);
  if (remaining === undefined || remaining.some((r) => r.branchRef === targetRef)) return false;
  const headsBase = join(dirs.commonDir, 'refs', 'heads');
  const logsHeadsBase = join(dirs.commonDir, 'logs', 'refs', 'heads');
  const refPath = join(dirs.commonDir, targetRef);
  const logPath = join(dirs.commonDir, 'logs', targetRef);
  if (statSync(`${refPath}.lock`, { throwIfNoEntry: false }) !== undefined) return false;
  clearSyncTurnGitCache();
  rmSync(refPath, { force: true });
  rmSync(logPath, { force: true });
  for (const [leaf, stopAt] of [[dirname(refPath), headsBase], [dirname(logPath), logsHeadsBase]] as const) {
    let cur = leaf;
    while (cur !== stopAt && cur.startsWith(`${stopAt}/`)) {
      try {
        if (readdirSync(cur).length > 0) break;
        rmdirSync(cur);
      } catch {
        break;
      }
      cur = dirname(cur);
    }
  }
  return true;
}

interface CachedLocalGitDirs {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly ctimeNs: bigint;
  readonly mtimeNs: bigint;
  readonly size: bigint;
  readonly isLinkedFile: boolean;
  readonly dirs: LocalGitDirs;
}

const localGitDirsCache = new Map<string, CachedLocalGitDirs>();
const syncTurnLocalDirsCache = new Map<string, LocalGitDirs | null>();

function resolveLocalGitDirsSync(
  worktreeRoot: string,
): LocalGitDirs | undefined {
  if (hasGitEnvOverride()) return undefined;
  const turnHit = syncTurnLocalDirsCache.get(worktreeRoot);
  if (turnHit !== undefined) return turnHit ?? undefined;
  scheduleSyncTurnGitCacheClear();
  const dotGitPath = join(worktreeRoot, '.git');
  const dotLstat = lstatSync(dotGitPath, { bigint: true, throwIfNoEntry: false });
  if (dotLstat !== undefined && !dotLstat.isSymbolicLink()) {
    const cached = localGitDirsCache.get(dotGitPath);
    if (
      cached !== undefined
      && cached.dev === dotLstat.dev
      && cached.ino === dotLstat.ino
      && cached.ctimeNs === dotLstat.ctimeNs
      && cached.mtimeNs === dotLstat.mtimeNs
      && cached.size === dotLstat.size
    ) {
      syncTurnLocalDirsCache.set(worktreeRoot, cached.dirs);
      return cached.dirs;
    }
  }
  const dotGit = dotLstat !== undefined && !dotLstat.isSymbolicLink()
    ? dotLstat
    : statSync(dotGitPath, { bigint: true, throwIfNoEntry: false });
  if (dotGit?.isDirectory()) {
    if (statSync(join(dotGitPath, 'commondir'), { throwIfNoEntry: false }) !== undefined) {
      syncTurnLocalDirsCache.set(worktreeRoot, null);
      return undefined;
    }
    if (!statSync(join(dotGitPath, 'HEAD'), { throwIfNoEntry: false })?.isFile()) {
      syncTurnLocalDirsCache.set(worktreeRoot, null);
      return undefined;
    }
    if (!statSync(join(dotGitPath, 'objects'), { throwIfNoEntry: false })?.isDirectory()) {
      syncTurnLocalDirsCache.set(worktreeRoot, null);
      return undefined;
    }
    try {
      const canonical = realpathSync(dotGitPath);
      const dirs = { gitDir: canonical, commonDir: canonical };
      if (dotLstat !== undefined && !dotLstat.isSymbolicLink() && canonical === dotGitPath) {
        if (localGitDirsCache.size >= 256) localGitDirsCache.clear();
        localGitDirsCache.set(dotGitPath, {
          dev: dotLstat.dev,
          ino: dotLstat.ino,
          ctimeNs: dotLstat.ctimeNs,
          mtimeNs: dotLstat.mtimeNs,
          size: dotLstat.size,
          isLinkedFile: false,
          dirs,
        });
      }
      syncTurnLocalDirsCache.set(worktreeRoot, dirs);
      return dirs;
    } catch {
      syncTurnLocalDirsCache.set(worktreeRoot, null);
      return undefined;
    }
  }
  if (dotGit?.isFile()) {
    try {
      const canonicalDotGit = realpathSync(dotGitPath);
      const text = readFileSync(canonicalDotGit, 'utf8');
      if (!text.startsWith('gitdir: ')) {
        syncTurnLocalDirsCache.set(worktreeRoot, null);
        return undefined;
      }
      const gitDir = realpathSync(resolve(dirname(canonicalDotGit), text.slice('gitdir: '.length).replace(/\r?\n$/, '')));
      const commonFile = join(gitDir, 'commondir');
      const commonDir = statSync(commonFile, { throwIfNoEntry: false })?.isFile()
        ? realpathSync(resolve(gitDir, readFileSync(commonFile, 'utf8').replace(/\r?\n$/, '')))
        : gitDir;
      if (!statSync(join(gitDir, 'HEAD'), { throwIfNoEntry: false })?.isFile()) {
        syncTurnLocalDirsCache.set(worktreeRoot, null);
        return undefined;
      }
      if (!statSync(join(commonDir, 'objects'), { throwIfNoEntry: false })?.isDirectory()) {
        syncTurnLocalDirsCache.set(worktreeRoot, null);
        return undefined;
      }
      const dirs = { gitDir, commonDir };
      if (dotLstat !== undefined && !dotLstat.isSymbolicLink() && canonicalDotGit === dotGitPath) {
        if (localGitDirsCache.size >= 256) localGitDirsCache.clear();
        localGitDirsCache.set(dotGitPath, {
          dev: dotLstat.dev,
          ino: dotLstat.ino,
          ctimeNs: dotLstat.ctimeNs,
          mtimeNs: dotLstat.mtimeNs,
          size: dotLstat.size,
          isLinkedFile: true,
          dirs,
        });
      }
      syncTurnLocalDirsCache.set(worktreeRoot, dirs);
      return dirs;
    } catch {
      syncTurnLocalDirsCache.set(worktreeRoot, null);
      return undefined;
    }
  }
  syncTurnLocalDirsCache.set(worktreeRoot, null);
  return undefined;
}

export function tryResolveLooseHeadSync(worktreeRoot: string): string | undefined {
  if (!isSystemGitActive() || !hasBenignGitConfigEnv(ambientEnv())) return undefined;
  const dirs = resolveLocalGitDirsSync(worktreeRoot);
  if (dirs === undefined) return undefined;
  const commonState = getSyncTurnCommonDirState(dirs.commonDir);
  if (commonState.hasReplaceRefs || commonState.objectsDirs === undefined) return undefined;
  const cacheKey = `${dirs.gitDir}\x000\x00HEAD`;
  const turnCached = syncTurnResolvedRefCache.get(cacheKey);
  if (typeof turnCached === 'string') return turnCached;
  if (turnCached === null) return undefined;
  scheduleSyncTurnGitCacheClear();
  const objectsDirs = commonState.objectsDirs;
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
    const resolved = isLooseCommitInDirs(objectsDirs, trimmed) ? trimmed : undefined;
    if (resolved !== undefined) {
      syncTurnResolvedRefCache.set(cacheKey, resolved);
      if (refToRead !== 'HEAD') syncTurnResolvedRefCache.set(`${dirs.gitDir}\x000\x00${refToRead}`, resolved);
    }
    return resolved;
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

export function readWindowsTrackedModes(worktreeRoot: string): ReadonlyMap<string, number> | undefined {
  if (process.platform !== 'win32') return new Map();
  const dirs = resolveLocalGitDirsSync(worktreeRoot);
  const raw = dirs && readOptionalIndexSync(join(dirs.gitDir, 'index'));
  if (dirs === undefined || !raw) return raw === null ? new Map() : undefined;
  const entries = parseGeneralDircV2Index(raw, detectRepoObjectFormatSync(dirs.commonDir) ?? 'sha1');
  return entries && new Map(entries.map((entry) => [entry.path, entry.mode]));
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
  trackedModes = readWindowsTrackedModes(dirPath),
): Buffer | null {
  let names: string[];
  try {
    names = readdirSync(dirPath);
    if (trackedModes === undefined) throw new Error('unreadable index');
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
        targetBytes = readLinkTarget(full);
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
      const childOid = collectDiskCommitTreeSync(full, rel, false, hashAlg, state, trackedModes);
      if (state.aborted) return null;
      if (childOid === null) continue;
      items.push({
        sortKey: Buffer.from(`${name}/`, 'utf8'),
        record: Buffer.concat([Buffer.from(`40000 ${name}\0`, 'utf8'), childOid]),
      });
    } else if (st.isFile()) {
      state.filesSeen += 1;
      if (state.filesSeen > 64 || st.size > 524_288 || trackedModes?.get(rel) === 0o120000) {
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
      const exec = isDiskExecutable(st.mode, trackedModes?.get(rel));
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
  if (!isSystemGitActive() || env.GIT_INDEX_FILE || !hasBenignGitConfigEnv(env)) {
    return undefined;
  }
  if (env.GIT_AUTHOR_DATE || env.GIT_COMMITTER_DATE) return undefined;
  const dirs = resolveLocalGitDirsSync(worktreeRoot);
  if (dirs === undefined) return undefined;
  const freshConfig = trackConfigRead(dirs.commonDir);
  if (hasPackedRefsTurnSync(dirs.commonDir)) return undefined;
  if (statSync(join(dirs.gitDir, 'index.lock'), { throwIfNoEntry: false }) !== undefined) return undefined;
  if (statSync(join(dirs.gitDir, 'MERGE_HEAD'), { throwIfNoEntry: false }) !== undefined) return undefined;
  const commonState = getSyncTurnCommonDirState(dirs.commonDir);
  const localCfg = commonState.rawConfig;
  const repoFmt = commonState.objectFormat;
  if (repoFmt === undefined || localCfg === '') return undefined;
  if (commonState.hasInfoDir && statSync(join(dirs.commonDir, 'info', 'attributes'), { throwIfNoEntry: false }) !== undefined) return undefined;
  if (userAttributesMayApply(worktreeRoot, dirs.commonDir, env)) return undefined;
  const noGlobalCfg = env.GIT_CONFIG_GLOBAL === '/dev/null' && env.GIT_CONFIG_NOSYSTEM === '1';
  if (
    (!noGlobalCfg || /sparsecheckout/i.test(localCfg))
    && (dirs.gitDir !== dirs.commonDir || commonState.hasInfoDir)
    && statSync(join(dirs.gitDir, 'info', 'sparse-checkout'), { throwIfNoEntry: false }) !== undefined
  ) return undefined;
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
  if (options.onlyTracked !== true
    && (inspectUserIgnoreSync(env) !== 'absent' || localExcludesMayApply(dirs, freshConfig()))) return undefined;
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
  const authorEmail = options.authorEmail ?? env.GIT_AUTHOR_EMAIL ?? 'test@localhost';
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
  if (needsWindowsAttributes(dirs, worktreeRoot, [], [...(readWindowsTrackedModes(worktreeRoot)?.keys() ?? [])])) return undefined;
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
  for (const file of state.indexFiles) {
    let st;
    try {
      st = lstatSync(file.fullPath, { bigint: true });
    } catch {
      return undefined;
    }
    entryBuffers.push(encodeStattedIndexEntry(st, file.mode, file.oidBuf, file.pathBuf, oidByteLen));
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
    writeFileSync(indexPath, Buffer.concat(serializeIndexV2(entryBuffers, repoFmt)));
    mkdirSync(dirname(targetRefFile), { recursive: true });
    writeFileSync(targetRefFile, `${commitSha}\n`);
    return commitSha;
  } finally {
    invalidateMutableSyncTurnGitState();
  }
}

export async function tryWriteSnapshotTreeAndIndexInProcess(
  worktreeRoot: string,
  indexOutPath: string,
): Promise<string | undefined> {
  return tryWriteDiskTree(worktreeRoot, indexOutPath);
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
  const commonState = getSyncTurnCommonDirState(dirs.commonDir);
  if (commonState.hasReplaceRefs || commonState.objectsDirs === undefined) return undefined;
  if (commonState.hasInfoDir && statSync(join(dirs.commonDir, 'info', 'grafts'), { throwIfNoEntry: false }) !== undefined) return undefined;
  if (hasShallowTurnSync(dirs.commonDir)) return undefined;
  const objectsDirs = commonState.objectsDirs;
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
  const commonState = getSyncTurnCommonDirState(dirs.commonDir);
  if (commonState.hasReplaceRefs || commonState.objectsDirs === undefined) return undefined;
  if (commonState.hasInfoDir && statSync(join(dirs.commonDir, 'info', 'grafts'), { throwIfNoEntry: false }) !== undefined) return undefined;
  if (hasShallowTurnSync(dirs.commonDir)) return undefined;
  const objectsDirs = commonState.objectsDirs;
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
  const commonState = getSyncTurnCommonDirState(dirs.commonDir);
  if (commonState.hasReplaceRefs || commonState.objectsDirs === undefined) return undefined;
  if (commonState.hasInfoDir && statSync(join(dirs.commonDir, 'info', 'grafts'), { throwIfNoEntry: false }) !== undefined) return undefined;
  if (hasShallowTurnSync(dirs.commonDir)) return undefined;
  const objectsDirs = commonState.objectsDirs;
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
  if (version === 'v2' && untrackedAll) {
    const fastV2 = tryStatusPorcelainV2AllSync(worktreeRoot);
    if (fastV2 !== undefined) return fastV2;
  }
  const headSha = await tryResolveLooseCommit(worktreeRoot, 'HEAD');
  if (typeof headSha !== 'string' || headSha.length !== 40) return undefined;
  const inspected = await inspectSmallWorktreeDiskAndIndex(worktreeRoot);
  if (inspected === undefined || !inspected.safeForUntrackedList) return undefined;
  if (hasReplaceRefsSync(inspected.dirs.commonDir)) return undefined;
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
  if (hasPackedRefsTurnSync(dirs.commonDir)) return undefined;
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
  if (hasReplaceRefsSync(dirs.commonDir)) return undefined;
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
  const commonState = getSyncTurnCommonDirState(dirs.commonDir);
  const repoFmt = commonState.objectFormat;
  if (repoFmt === undefined || (repoFmt === 'sha256' ? 64 : 40) !== firstLen) return undefined;
  if (commonState.hasReplaceRefs || commonState.objectsDirs === undefined) return undefined;
  const objectsDirs = commonState.objectsDirs;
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
  if (!isSystemConfigDisabled(env)) {
    const sysPath = env.GIT_CONFIG_SYSTEM ?? systemGitConfigPath();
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

function encodeStattedIndexEntry(
  st: BigIntStats,
  mode: number,
  oidBuf: Buffer,
  pathBuf: Buffer,
  oidByteLen: 20 | 32,
): Buffer {
  const flagsOffset = 40 + oidByteLen;
  const nameOffset = 42 + oidByteLen;
  const entry = Buffer.alloc((nameOffset + pathBuf.length + 8) & ~7);
  entry.writeUInt32BE(Number(st.ctimeNs / 1_000_000_000n) >>> 0, 0);
  entry.writeUInt32BE(Number(st.ctimeNs % 1_000_000_000n) >>> 0, 4);
  entry.writeUInt32BE(Number(st.mtimeNs / 1_000_000_000n) >>> 0, 8);
  entry.writeUInt32BE(Number(st.mtimeNs % 1_000_000_000n) >>> 0, 12);
  entry.writeUInt32BE(Number(st.dev & 0xffffffffn) >>> 0, 16);
  entry.writeUInt32BE(Number(st.ino & 0xffffffffn) >>> 0, 20);
  entry.writeUInt32BE(mode, 24);
  entry.writeUInt32BE(Number(st.uid & 0xffffffffn) >>> 0, 28);
  entry.writeUInt32BE(Number(st.gid & 0xffffffffn) >>> 0, 32);
  entry.writeUInt32BE(Number(st.size & 0xffffffffn) >>> 0, 36);
  oidBuf.copy(entry, 40);
  entry.writeUInt16BE(Math.min(pathBuf.length, 0x0fff), flagsOffset);
  pathBuf.copy(entry, nameOffset);
  return entry;
}

function serializeIndexV2(entries: readonly Buffer[], repoFmt: 'sha1' | 'sha256'): [body: Buffer, trailer: Buffer] {
  const header = Buffer.alloc(12);
  header.write('DIRC', 0, 'latin1');
  header.writeUInt32BE(2, 4);
  header.writeUInt32BE(entries.length, 8);
  const body = Buffer.concat([header, ...entries]);
  return [body, createHash(repoFmt).update(body).digest()];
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
  dirs: LocalGitDirs,
  relPaths: readonly string[],
): Promise<boolean> {
  const localCfg = await readFile(join(dirs.commonDir, 'config'), 'utf8').catch(() => '');
  if (localCfg === '' || !/^\s*bare\s*=\s*false\s*$/im.test(localCfg) || unsafeLocalTreeConfig.test(localCfg)) {
    return false;
  }
  if (userAttributesMayApply(worktreeRoot, dirs.commonDir, ambientEnv())) return false;
  const safety = await inspectWorktreeConfigSafety(dirs, ambientEnv());
  if (!safety.safeForCleanCheck || !safety.safeForUntrackedList || localExcludesMayApply(dirs, localCfg)) return false;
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
  return stageRegularFiles(worktreeRoot, dirs, relPaths, indexPath, entryMap);
}

function parentsOf(path: string): string[] {
  const parents: string[] = [];
  for (let slash = path.indexOf('/'); slash !== -1; slash = path.indexOf('/', slash + 1)) parents.push(path.slice(0, slash));
  return parents;
}

function stageRegularFiles(
  worktreeRoot: string,
  dirs: { readonly commonDir: string },
  relPaths: readonly string[],
  indexPath: string,
  entryMap: Map<string, Buffer>,
  listings: DirListings = new Map(),
): boolean {
  const payloads: Buffer[] = [];
  const hasCaseAlias = caseAliasFinder(entryMap.keys());
  for (const relPath of relPaths) {
    if (hasCaseAlias(relPath) || needsNativePathLookup(worktreeRoot, relPath, listings, ['.gitignore', '.gitattributes'])) return false;
    const fullPath = join(worktreeRoot, relPath);
    const st = lstatSync(fullPath, { bigint: true, throwIfNoEntry: false });
    if (st === undefined || !st.isFile() || st.isSymbolicLink() || st.size > 1_100_000n) return false;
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
    const exec = isDiskExecutable(Number(st.mode), entryMap.get(relPath)?.readUInt32BE(24));
    entryMap.set(relPath, encodeStattedIndexEntry(st, exec ? 0o100755 : 0o100644, blobOid, pathBuf, 20));
  }
  if (entryMap.size > 64) return false;
  const sorted = [...entryMap.entries()]
    .map(([p, buf]) => ({ path: p, key: Buffer.from(p, 'utf8'), buf }))
    .sort((a, b) => Buffer.compare(a.key, b.key));
  if (sorted.some(({ path }) => parentsOf(path).some((parent) => entryMap.has(parent)))) return false;
  try {
    for (const payload of payloads) {
      writeLooseSha1ObjectSync(dirs.commonDir, payload);
    }
    writeFileSync(indexPath, Buffer.concat(serializeIndexV2(sorted.map((s) => s.buf), 'sha1')));
    return true;
  } finally {
    invalidateMutableSyncTurnGitState();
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
  dirs: LocalGitDirs,
  options: {
    readonly message: string;
    readonly allowEmpty: boolean;
    readonly authorName: string;
    readonly authorEmail: string;
    readonly committerName: string;
    readonly committerEmail: string;
  },
): string | undefined {
  if (hasPackedRefsTurnSync(dirs.commonDir)) return undefined;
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
  } finally {
    invalidateMutableSyncTurnGitState();
  }
}

function tryExecLocalGitConfig(cwd: string, rest: readonly string[]): string | undefined {
  if (
    (rest.length === 2 && rest[1] === 'remote.origin.promisor')
    || (rest.length === 3 && rest[1] === '--get' && rest[2] === 'remote.origin.promisor')
  ) {
    const dirs = resolveLocalGitDirsSync(cwd);
    if (dirs === undefined) return undefined;
    try {
      const cfg = readFileSync(join(dirs.commonDir, 'config'), 'utf8');
      if (!/\[(?:include|includeIf)\b/i.test(cfg)) {
        let inOrigin = false;
        let val: string | undefined;
        for (const rawLine of cfg.split(/\r?\n/)) {
          const t = rawLine.trim();
          if (t === '' || t.startsWith('#') || t.startsWith(';')) continue;
          if (t.startsWith('[')) {
            const match = classifyOriginSection(t);
            if (match === undefined) return undefined;
            inOrigin = match;
            continue;
          }
          if (inOrigin) {
            const kv = /^promisor\s*=\s*(\S+)$/i.exec(t);
            if (kv?.[1] !== undefined) val = kv[1];
          }
        }
        if (val !== undefined) return `${val}\n`;
      }
    } catch {}
    return undefined;
  }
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
  if (
    dirs === undefined
    || (dirs.gitDir !== dirs.commonDir && statSync(join(dirs.gitDir, 'config.worktree'), { throwIfNoEntry: false }) !== undefined)
  ) return undefined;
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

function parseCommitArgs(rest: readonly string[], allowAmend: boolean) {
  let quiet = false;
  let allTracked = false;
  let allowEmpty = false;
  let noVerify = false;
  let amend = false;
  let message: string | undefined;
  for (let i = 1; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === undefined) return undefined;
    if (arg === '-q' || arg === '--quiet') quiet = true;
    else if (arg === '-a' || arg === '--all') allTracked = true;
    else if (arg === '--allow-empty') allowEmpty = true;
    else if (allowAmend && arg === '--amend') amend = true;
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
  return { quiet, allTracked, allowEmpty, noVerify, amend, cleanMsg };
}

export async function tryExecGitWriteInProcess(initialCwd: string, callerArgs: readonly string[]): Promise<string | undefined> {
  if (!isSystemGitActive() || hasGitEnvOverride() || !hasBenignGitConfigEnv()) {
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
    && ['darwin', 'linux', 'win32'].includes(process.platform)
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
        `[core]\n\trepositoryformatversion = 0\n\tfilemode = ${process.platform === 'win32' ? 'false\n\tignorecase = true' : 'true'}\n\tbare = false\n\tlogallrefupdates = true\n${darwinLines}`,
      );
      return quiet ? '' : `Initialized empty Git repository in ${realpathSync(dotGit)}/\n`;
    } catch {
      return undefined;
    }
  }

  if (sub === 'config') return tryExecLocalGitConfig(cwd, rest);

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
      const tree = await tryWriteDiskTree(canonicalCwd, join(dirs.gitDir, 'index'));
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
    const commit = parseCommitArgs(rest, false);
    if (commit === undefined) return undefined;
    const { quiet, allTracked, allowEmpty, noVerify, cleanMsg } = commit;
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


  return undefined;
}

export function tryRefreshWorktreeIndexStatCacheSync(worktreeRoot: string): boolean {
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
  if (hasReplaceRefsSync(dirs.commonDir)) return undefined;
  const objectsDirs = resolveObjectsDirs(dirs.commonDir);
  if (objectsDirs === undefined) return undefined;
  if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(ref)) {
    return isLooseCommitInDirs(objectsDirs, ref) ? ref : undefined;
  }
  const normalizedRef = ref === '@' ? 'HEAD' : ref;
  const cacheKey = `${dirs.gitDir}\x000\x00${normalizedRef}`;
  const turnCached = syncTurnResolvedRefCache.get(cacheKey);
  if (typeof turnCached === 'string') return turnCached;
  if (turnCached === null) return undefined;
  scheduleSyncTurnGitCacheClear();
  const firstParentOid = /^([0-9a-f]{40}|[0-9a-f]{64})(?:~1|\^1?)$/.exec(ref);
  if (firstParentOid?.[1] !== undefined) {
    const p0 = readLooseCommitParentsInDirs(objectsDirs, firstParentOid[1])?.[0];
    const resolved = p0 !== undefined && isLooseCommitInDirs(objectsDirs, p0) ? p0 : undefined;
    if (resolved !== undefined) syncTurnResolvedRefCache.set(cacheKey, resolved);
    return resolved;
  }
  const hasPackedRefs = hasPackedRefsTurnSync(dirs.commonDir);
  let current: string | undefined;
  if (
    normalizedRef === 'HEAD'
    || (normalizedRef.startsWith('refs/') && !normalizedRef.includes('..') && !/[~^:@\\*?[{\s]/.test(normalizedRef))
  ) {
    current = normalizedRef;
  } else if (
    !hasPackedRefs && /^[A-Za-z0-9._/-]+$/.test(normalizedRef) && !normalizedRef.includes('..')
    && statSync(join(dirs.gitDir, normalizedRef), { throwIfNoEntry: false }) === undefined
    && (dirs.gitDir === dirs.commonDir || statSync(join(dirs.commonDir, normalizedRef), { throwIfNoEntry: false }) === undefined)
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
    const resolved = isLooseCommitInDirs(objectsDirs, trimmed) ? trimmed : undefined;
    if (resolved !== undefined) {
      syncTurnResolvedRefCache.set(cacheKey, resolved);
      if (refToRead !== normalizedRef) syncTurnResolvedRefCache.set(`${dirs.gitDir}\x000\x00${refToRead}`, resolved);
    }
    return resolved;
  }
  return undefined;
}

function systemEtcPaths(name: string): readonly string[] {
  const binDir = process.platform === 'win32' && initialSystemGitBinary !== undefined ? dirname(initialSystemGitBinary) : undefined;
  return binDir === undefined ? [] : ['..', '../..'].map((parent) => resolve(binDir, parent, 'etc', name));
}

function systemGitConfigPath(): string {
  return systemEtcPaths('gitconfig').find((path) => existsSync(path)) ?? '/etc/gitconfig';
}

function gitUserConfigDir(env: NodeJS.ProcessEnv): string {
  return env.XDG_CONFIG_HOME || `${env.HOME ?? homedir()}/.config`;
}

function hasMixedCaseConfigEnv(env: NodeJS.ProcessEnv): boolean {
  return Object.entries(env).some(([key, value]) => value !== undefined
    && key !== key.toUpperCase() && /^(?:home(?:drive|path)?|userprofile|xdg_config_home|git_config(?:_.*)?)$/i.test(key));
}

function hasAmbiguousWindowsProfile(env: NodeJS.ProcessEnv): boolean {
  const profile = env.USERPROFILE;
  const homeShare = `${env.HOMEDRIVE ?? ''}${env.HOMEPATH ?? ''}`;
  return (profile !== undefined && profile !== homedir()) || (homeShare !== '' && homeShare !== profile);
}

function inspectUserIgnoreSync(env: NodeJS.ProcessEnv, allowPlainInclude = false): 'absent' | 'present' | 'unsafe' {
  const onWindows = process.platform === 'win32';
  if (!hasBenignGitConfigEnv(env) || (onWindows && hasMixedCaseConfigEnv(env))) return 'unsafe';
  const home = env.HOME ?? homedir();
  const configs: string[] = [];
  if (!isSystemConfigDisabled(env)) {
    const systemConfig = env.GIT_CONFIG_SYSTEM ?? systemGitConfigPath();
    if (!isDisabledConfigPath(systemConfig)) configs.push(systemConfig);
  }
  const userDir = gitUserConfigDir(env);
  const globalDisabled = env.GIT_CONFIG_GLOBAL !== undefined && isDisabledConfigPath(env.GIT_CONFIG_GLOBAL);
  const ambiguousHome = onWindows && env.HOME === undefined && hasAmbiguousWindowsProfile(env);
  if (!globalDisabled) {
    if (ambiguousHome) return 'unsafe';
    configs.push(...(env.GIT_CONFIG_GLOBAL !== undefined ? [env.GIT_CONFIG_GLOBAL] : [`${home}/.gitconfig`, `${userDir}/git/config`]));
  }
  const acceptPlainInclude = allowPlainInclude && hasInlineAttributesFile(env);
  let hasExcludesFile = false;
  for (const path of configs) {
    const config = inspectSharedConfigSync(path, acceptPlainInclude);
    if (config === 'unsafe') return 'unsafe';
    if (config === 'present') hasExcludesFile = true;
  }
  if (hasExcludesFile || (ambiguousHome && !env.XDG_CONFIG_HOME)) return 'present';
  const hasProfile = !globalDisabled || env.HOME !== undefined || Boolean(env.XDG_CONFIG_HOME)
    || (onWindows && env.USERPROFILE !== undefined);
  if (!hasProfile) return 'absent';
  try {
    return !isAbsolute(userDir) || statSync(`${userDir}/git/ignore`, { throwIfNoEntry: false }) !== undefined ? 'present' : 'absent';
  } catch {
    return 'present';
  }
}

function inspectWorktreeConfigSafetySync(
  dirs: LocalGitDirs,
  env: NodeJS.ProcessEnv,
  allowSha256 = false,
  ignoreContentFilters = false,
): { readonly safeForCleanCheck: boolean; readonly safeForUntrackedList: boolean; readonly hasGlobalIgnore: boolean } {
  const unsafe = { safeForCleanCheck: false, safeForUntrackedList: false, hasGlobalIgnore: true };
  if (env.GIT_INDEX_FILE === '') return unsafe;
  const commonState = getSyncTurnCommonDirState(dirs.commonDir);
  const localCfg = commonState.rawConfig;
  const unsafeCfgPattern = ignoreContentFilters
    ? /\[(?:include|includeIf|submodule)\b|^\s*(?:excludesfile|worktree)\s*=|^\s*objectformat\s*=(?!\s*(?:sha1|sha256)[ \t]*$)/im
    : (allowSha256
      ? new RegExp(String.raw`${unsafeSharedConfig}|^\s*objectformat\s*=(?!\s*(?:sha1|sha256)[ \t]*$)`, 'im')
      : unsafeLocalTreeConfig);
  if (localCfg === '' || unsafeCfgPattern.test(localCfg)) return unsafe;
  const userIgnore = inspectUserIgnoreSync(env, true);
  if (userIgnore === 'unsafe') return unsafe;
  const hasGlobalIgnore = userIgnore === 'present';
  const userDir = gitUserConfigDir(env);
  if (!ignoreContentFilters && (!env.GIT_ATTR_NOSYSTEM || env.GIT_ATTR_NOSYSTEM === '0' || env.GIT_ATTR_NOSYSTEM === 'false')) {
    if (cachedSysGitattributesExists === undefined) {
      cachedSysGitattributesExists = ['/etc/gitattributes', '/usr/local/etc/gitattributes', '/opt/homebrew/etc/gitattributes']
        .concat(systemEtcPaths('gitattributes'))
        .some((attrPath) => statSync(attrPath, { throwIfNoEntry: false }) !== undefined);
    }
    if (cachedSysGitattributesExists) return unsafe;
  }
  if (!ignoreContentFilters && env.GIT_CONFIG_GLOBAL !== '/dev/null' && env.GIT_ATTR_NOSYSTEM !== '1') {
    if (statSync(`${userDir}/git/attributes`, { throwIfNoEntry: false }) !== undefined) return unsafe;
  }
  const checkSparse = !(env.GIT_CONFIG_GLOBAL === '/dev/null' && env.GIT_CONFIG_NOSYSTEM === '1' && !/sparsecheckout/i.test(localCfg));
  if (commonState.hasInfoDir) {
    if (!ignoreContentFilters && statSync(join(dirs.commonDir, 'info', 'attributes'), { throwIfNoEntry: false }) !== undefined) return unsafe;
    if (checkSparse && dirs.gitDir === dirs.commonDir && statSync(join(dirs.gitDir, 'info', 'sparse-checkout'), { throwIfNoEntry: false }) !== undefined) {
      return unsafe;
    }
  }
  if (!ignoreContentFilters && dirs.gitDir !== dirs.commonDir && statSync(join(dirs.gitDir, 'info', 'attributes'), { throwIfNoEntry: false }) !== undefined) {
    return unsafe;
  }
  if (checkSparse && dirs.gitDir !== dirs.commonDir && statSync(join(dirs.gitDir, 'info', 'sparse-checkout'), { throwIfNoEntry: false }) !== undefined) {
    return unsafe;
  }
  const allowsUntracked = once(() => !hasGlobalIgnore && commonState.excludeIsBlank);
  return {
    safeForCleanCheck: true,
    get safeForUntrackedList(): boolean { return allowsUntracked(); },
    hasGlobalIgnore,
  };
}

function tryStageAllSync(worktreeRoot: string, dirs: LocalGitDirs, env: NodeJS.ProcessEnv): boolean {
  let localCfg = '';
  try {
    localCfg = readFileSync(join(dirs.commonDir, 'config'), 'utf8');
  } catch {
    return false;
  }
  if (localCfg === '' || /^\s*objectformat\s*=\s*(?!sha1\s*$)/im.test(localCfg)) return false;
  const safety = inspectWorktreeConfigSafetySync(dirs, env);
  if (!safety.safeForCleanCheck || !safety.safeForUntrackedList || localExcludesMayApply(dirs, localCfg)) return false;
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
    entryBuffers.push(encodeStattedIndexEntry(st, file.mode, file.oidBuf, file.pathBuf, 20));
  }
  try {
    for (const payload of state.payloads) {
      writeLooseSha1ObjectSync(dirs.commonDir, payload);
    }
    writeFileSync(indexPath, Buffer.concat(serializeIndexV2(entryBuffers, 'sha1')));
    return true;
  } finally {
    invalidateMutableSyncTurnGitState();
  }
}

function tryStageRegularFilesSync(
  worktreeRoot: string,
  dirs: LocalGitDirs,
  relPaths: readonly string[],
  env: NodeJS.ProcessEnv,
  listings: DirListings,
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
  if (!safety.safeForCleanCheck || !safety.safeForUntrackedList || localExcludesMayApply(dirs, localCfg)) return false;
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
  return stageRegularFiles(worktreeRoot, dirs, relPaths, indexPath, entryMap, listings);
}

const globalInitConfigCache = new Map<string, { readonly mtimeMs: number; readonly unsafe: boolean; readonly defaultBranch?: string }>();

function inspectGlobalInitDefaultBranchSync(env: NodeJS.ProcessEnv): string | undefined {
  if (env.GIT_CONFIG_GLOBAL === '/dev/null' && env.GIT_CONFIG_NOSYSTEM === '1') return 'master';
  const home = env.HOME ?? homedir();
  const files: string[] = [];
  if (!isSystemConfigDisabled(env)) {
    const sysPath = env.GIT_CONFIG_SYSTEM ?? systemGitConfigPath();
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
  if (lower === 'core.autocrlf') {
    return lowerVal === 'true' || lowerVal === 'false' || lowerVal === 'input';
  }
  if (
    lower === 'core.precomposeunicode' || lower === 'core.quotepath' || lower === 'core.trustctime'
    || lower === 'diff.renames' || lower === 'diff.noprefix' || lower === 'diff.autorefreshindex'
  ) {
    return lowerVal === 'true' || lowerVal === 'false';
  }
  if (lower === 'commit.gpgsign') return lowerVal === 'false' || lowerVal === '0';
  if (lower === 'core.filemode' || lower === 'core.symlinks' || lower === 'uploadpack.allowfilter') {
    return lowerVal === 'true';
  }
  if (lower === 'status.showuntrackedfiles') {
    return lowerVal === 'no' || lowerVal === 'normal' || lowerVal === 'all';
  }
  if (lower === 'diff.interhunkcontext' || lower === 'diff.context') {
    return /^\d+$/.test(lowerVal);
  }
  if (lower === 'diff.suppressblankempty') {
    return lowerVal === 'true' || lowerVal === 'false';
  }
  return false;
}

function isCleanWorktreeAtHeadSync(
  worktreeRoot: string,
  dirs: LocalGitDirs,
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
  const state: DiskTreeWalkState = {
    filesSeen: 0, aborted: false, files: new Map(), tracked: indexEntries, rejectsUntracked: () => true,
  };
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

function mayBeHeldByAnotherWorktree(
  dirs: LocalGitDirs,
  branch: string,
): boolean {
  const otherGitDirs = dirs.gitDir === dirs.commonDir ? [] : [dirs.commonDir];
  const wtBase = join(dirs.commonDir, 'worktrees');
  try {
    if (statSync(wtBase, { throwIfNoEntry: false })?.isDirectory()) {
      for (const name of readdirSync(wtBase)) {
        const adminDir = realpathSync(join(wtBase, name));
        if (adminDir !== dirs.gitDir) otherGitDirs.push(adminDir);
      }
    }
    const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
    const readLine = (path: string): string => readFileSync(path, 'utf8').replace(/\r?\n$/, '');
    return otherGitDirs.some((gitDir) => {
      const headFile = join(gitDir, 'HEAD');
      if (!lstatSync(headFile).isFile()) return true;
      const head = readLine(headFile);
      const held = /^ref: refs\/heads\/(\S+)$/.exec(head)?.[1];
      if (held === undefined) {
        if (!objectId.test(head)) return true;
      } else {
        if (held === branch || !isSimpleValidBranchName(held)) return true;
        const refFile = join(dirs.commonDir, 'refs', 'heads', held);
        const ref = lstatSync(refFile, { throwIfNoEntry: false });
        if (ref !== undefined && (!ref.isFile() || !objectId.test(readLine(refFile)))) return true;
      }
      return ['rebase-merge', 'rebase-apply', 'BISECT_LOG'].some((name) => existsSync(join(gitDir, name)));
    });
  } catch {
    return true;
  }
}

const branchChangeBlocker = /^(?:index\.lock|MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|rebase-merge|rebase-apply|sequencer)$/iu;

function tryFastCheckoutOrSwitchSync(
  cwd: string,
  rest: readonly string[],
  env: NodeJS.ProcessEnv,
  inlineHooksNull: boolean,
): string | undefined {
  if (rest[0] === 'checkout' && rest.length === 3 && rest[1] === '--' && rest[2] !== undefined && !rest[2].startsWith('-')) {
    const relPath = rest[2];
    if (relPath.includes('..') || relPath.startsWith('/') || relPath.endsWith('/')) return undefined;
    const dirs = resolveLocalGitDirsSync(cwd);
    if (dirs === undefined || statSync(join(dirs.gitDir, 'index.lock'), { throwIfNoEntry: false }) !== undefined) return undefined;
    let canonicalCwd: string;
    try { canonicalCwd = realpathSync(cwd); } catch { return undefined; }
    const isRoot = dirs.gitDir === dirs.commonDir
      ? basename(dirs.commonDir) === '.git' && dirname(dirs.commonDir) === canonicalCwd
      : lstatSync(join(canonicalCwd, '.git'), { throwIfNoEntry: false })?.isFile() === true;
    if (!isRoot) return undefined;
    const repoFmt = detectRepoObjectFormatSync(dirs.commonDir);
    if (repoFmt !== 'sha1') return undefined;
    const safety = inspectWorktreeConfigSafetySync(dirs, env, false, true);
    if (!safety.safeForCleanCheck) return undefined;
    let localCfg = '';
    try { localCfg = readFileSync(join(dirs.commonDir, 'config'), 'utf8'); } catch { return undefined; }
    if (/\[filter\b|^\s*(?:eol|attributesfile)\s*=/im.test(localCfg)) return undefined;
    let autocrlf = false;
    const acMatch = /^\s*autocrlf\s*=\s*(\S+)\s*$/im.exec(localCfg);
    if (acMatch?.[1] !== undefined) {
      const v = acMatch[1].toLowerCase();
      if (v === 'true') autocrlf = true;
      else if (v !== 'false') return undefined;
    }
    if (statSync(join(canonicalCwd, '.gitattributes'), { throwIfNoEntry: false }) !== undefined) {
      let raw = '';
      try { raw = readFileSync(join(canonicalCwd, '.gitattributes'), 'utf8'); } catch { return undefined; }
      if (raw.trim() !== '*.ts binary') return undefined;
    }
    let infoEolCrlf = false;
    const infoAttr = join(dirs.commonDir, 'info', 'attributes');
    if (statSync(infoAttr, { throwIfNoEntry: false }) !== undefined) {
      let raw = '';
      try { raw = readFileSync(infoAttr, 'utf8'); } catch { return undefined; }
      if (raw.trim() !== '*.ts text eol=crlf') return undefined;
      infoEolCrlf = relPath.endsWith('.ts');
    }
    const objectsDirs = resolveObjectsDirs(dirs.commonDir);
    if (objectsDirs === undefined) return undefined;
    let entries: GeneralIndexEntry[] | undefined;
    try { entries = parseGeneralDircV2Index(readFileSync(join(dirs.gitDir, 'index')), 'sha1'); } catch { return undefined; }
    if (entries === undefined || entries.some((e) => e.stage !== 0)) return undefined;
    if (userAttributesMayApply(canonicalCwd, dirs.commonDir) || needsWindowsAttributes(dirs, canonicalCwd, [relPath], entries.map((e) => e.path))) return undefined;
    const target = entries.find((e) => e.path === relPath);
    if (target === undefined || (target.mode !== 0o100644 && target.mode !== 0o100755)) return undefined;
    const blobBytes = readLooseBlobBytesInDirs(objectsDirs, target.oid.toString('hex'), 262_144);
    if (blobBytes === undefined) return undefined;
    let outBytes = blobBytes;
    if ((autocrlf || infoEolCrlf) && !blobBytes.includes(0) && !blobBytes.includes(0x0d)) {
      outBytes = Buffer.from(blobBytes.toString('latin1').replaceAll('\n', '\r\n'), 'latin1');
    }
    try {
      const full = join(canonicalCwd, relPath);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, outBytes, { mode: target.mode === 0o100755 ? 0o755 : 0o644 });
      const nextEntries: GeneralIndexEntry[] = entries.map((e) => e.path === relPath ? { path: e.path, pathBuf: e.pathBuf, mode: e.mode, stage: 0, oid: e.oid } : e);
      if (!writeGeneralDircV2Index(join(dirs.gitDir, 'index'), nextEntries, 'sha1', canonicalCwd)) return undefined;
      return '';
    } catch {
      return undefined;
    }
  }
  const isSwitch = rest[0] === 'switch';
  let createBranch: string | undefined;
  let detach = false;
  let track = false;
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
    } else if (arg === '--track' || arg === '-t') {
      track = true;
    } else if (!arg.startsWith('-') && targetArg === undefined) {
      targetArg = arg;
    } else {
      return undefined;
    }
  }
  const dirs = resolveLocalGitDirsSync(cwd);
  if (dirs === undefined) return undefined;
  let canonicalCwd: string;
  try {
    canonicalCwd = realpathSync(cwd);
    const entries = readdirSync(dirs.gitDir, { withFileTypes: true });
    const head = entries.find((entry) => entry.name === 'HEAD') ?? lstatSync(join(dirs.gitDir, 'HEAD'));
    if (
      !head.isFile()
      || entries.some((entry) => branchChangeBlocker.test(entry.name))
      || statSync(join(dirs.gitDir, 'index.lock'), { throwIfNoEntry: false }) !== undefined
    ) return undefined;
  } catch {
    return undefined;
  }
  const isRoot = dirs.gitDir === dirs.commonDir
    ? basename(dirs.commonDir) === '.git' && dirname(dirs.commonDir) === canonicalCwd
    : lstatSync(join(canonicalCwd, '.git'), { throwIfNoEntry: false })?.isFile() === true;
  if (!isRoot) return undefined;
  if (hasPackedRefsTurnSync(dirs.commonDir)) return undefined;
  let localCfg = '';
  try { localCfg = readFileSync(join(dirs.commonDir, 'config'), 'utf8'); } catch { return undefined; }
  const repoFmt = detectRepoObjectFormatSync(dirs.commonDir);
  if (repoFmt === undefined) return undefined;
  if (localCfg === '' || !/^\s*bare\s*=\s*false\s*$/im.test(localCfg) || /\[(?:include|includeIf|filter|submodule)\b|^\s*(?:autocrlf|safecrlf|eol|excludesfile|attributesfile|worktree)\s*=/im.test(localCfg)) return undefined;
  const parsedLocal = parsePlainLocalCommitConfig(localCfg);
  if (parsedLocal === undefined) return undefined;
  const hooksDisabled = inlineHooksNull || parsedLocal.hooksPath === '/dev/null';
  if (!hooksDisabled) {
    if (parsedLocal.hooksPath !== undefined || inspectGlobalHooksOrGpgSync(env).hasHooksPath) return undefined;
    if (statSync(join(dirs.commonDir, 'hooks', 'post-checkout'), { throwIfNoEntry: false }) !== undefined) return undefined;
  }

  if (createBranch !== undefined && !detach) {
    if (!isSimpleValidBranchName(createBranch)) return undefined;
    const newRefFile = join(dirs.commonDir, 'refs', 'heads', createBranch);
    if (lstatSync(newRefFile, { throwIfNoEntry: false }) !== undefined || statSync(`${newRefFile}.lock`, { throwIfNoEntry: false }) !== undefined) {
      return undefined;
    }
    const headSha = tryResolveLooseCommitSync(canonicalCwd, 'HEAD');
    const startSha = targetArg === undefined ? headSha : tryResolveLooseCommitSync(canonicalCwd, targetArg);
    if (targetArg !== undefined && startSha === undefined) return undefined;
    if (targetArg !== undefined && startSha !== headSha) {
      if (track || startSha === undefined || headSha === undefined) return undefined;
      const detached = tryFastCheckoutOrSwitchSync(cwd, ['checkout', '-q', '--detach', startSha], env, inlineHooksNull);
      if (detached === undefined) return undefined;
      try {
        mkdirSync(dirname(newRefFile), { recursive: true });
        writeFileSync(newRefFile, `${startSha}\n`);
        writeFileSync(join(dirs.gitDir, 'HEAD'), `ref: refs/heads/${createBranch}\n`);
        return '';
      } catch {
        return undefined;
      }
    }
    try {
      if (startSha !== undefined) {
        mkdirSync(dirname(newRefFile), { recursive: true });
        writeFileSync(newRefFile, `${startSha}\n`);
      }
      if (track && targetArg !== undefined && isSimpleValidBranchName(targetArg)) {
        const cfgPath = join(dirs.commonDir, 'config');
        const nl = localCfg.endsWith('\n') ? '' : '\n';
        writeFileSync(cfgPath, `${localCfg}${nl}[branch "${createBranch}"]\n\tremote = .\n\tmerge = refs/heads/${targetArg}\n`);
      }
      writeFileSync(join(dirs.gitDir, 'HEAD'), `ref: refs/heads/${createBranch}\n`);
      return '';
    } catch {
      return undefined;
    }
  }

  if (createBranch !== undefined || track) return undefined;
  if (!detach && (targetArg === undefined || mayBeHeldByAnotherWorktree(dirs, targetArg))) return undefined;
  const currentHeadSha = tryResolveLooseCommitSync(canonicalCwd, 'HEAD');
  if (currentHeadSha === undefined) return undefined;
  if (repoFmt === 'sha256') {
    return trySwitchCleanLooseTreeGeneralSync(canonicalCwd, dirs, currentHeadSha, detach, targetArg, 'sha256');
  }
  const cleanInfo = isCleanWorktreeAtHeadSync(canonicalCwd, dirs, currentHeadSha, env);
  if (cleanInfo === undefined) {
    return trySwitchCleanLooseTreeGeneralSync(canonicalCwd, dirs, currentHeadSha, detach, targetArg, 'sha1');
  }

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

  if (!applyCleanTreeTransitionSync(canonicalCwd, dirs, objectsDirs, targetTree, cleanInfo, true)) return undefined;
  try {
    writeFileSync(join(dirs.gitDir, 'HEAD'), nextHeadContent);
    return '';
  } catch {
    return undefined;
  }
}

function applyCleanTreeTransitionSync(
  canonicalCwd: string,
  dirs: LocalGitDirs,
  objectsDirs: readonly string[],
  targetTree: string,
  cleanInfo: { readonly diskFiles: ReadonlyMap<string, DiskFileEntry> },
  allowControlChars: boolean,
): boolean {
  if (userAttributesMayApply(canonicalCwd, dirs.commonDir)) return false;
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
    const map = parseLooseTreeMapInDirs(objectsDirs, oid, allowControlChars);
    if (map === undefined) return false;
    const seenLower = new Set<string>();
    for (const [name, entry] of map) {
      if (name === '.' || name === '..' || name === '.git' || name === '.gitignore' || name === '.gitattributes') return false;
      if (isUnsafeWindowsEntry(name)) return false;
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
  if (!walk(targetTree, '')) return false;
  const nextPathSet = new Set(nextFiles.map((f) => f.relPath));
  const nextDirSet = new Set(dirsToCreate);
  for (const oldPath of cleanInfo.diskFiles.keys()) {
    if (nextDirSet.has(oldPath)) return false;
  }
  for (const f of nextFiles) {
    let p = dirname(f.relPath);
    while (p !== '.' && p !== '') {
      if (cleanInfo.diskFiles.has(p) && nextPathSet.has(p)) return false;
      p = dirname(p);
    }
  }
  nextFiles.sort((a, b) => Buffer.compare(a.pathBuf, b.pathBuf));
  try {
    if (!canReplacePaths(canonicalCwd, cleanInfo.diskFiles.keys(), nextPathSet)) return false;
    for (const oldPath of cleanInfo.diskFiles.keys()) {
      if (!nextPathSet.has(oldPath)) {
        unlinkSync(join(canonicalCwd, oldPath));
        removeEmptyParentsSync(canonicalCwd, oldPath);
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
      entryBuffers.push(encodeStattedIndexEntry(st, targetMode, file.oidBuf, file.pathBuf, 20));
    }
    writeFileSync(join(dirs.gitDir, 'index'), Buffer.concat(serializeIndexV2(entryBuffers, 'sha1')));
    return true;
  } catch {
    return false;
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
  const dirs = resolveLocalGitDirsSync(repoRoot);
  if (dirs === undefined || basename(dirs.commonDir) !== '.git') return false;
  if (hasPackedRefsTurnSync(dirs.commonDir)) return false;
  let localCfg = '';
  try { localCfg = readFileSync(join(dirs.commonDir, 'config'), 'utf8'); } catch { return false; }
  if (localCfg === '' || !/^\s*bare\s*=\s*false\s*$/im.test(localCfg) || unsafeLocalTreeConfig.test(localCfg)) return false;
  if (needsWindowsAttributes(dirs, repoRoot, [])) return false;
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
  const plan = readLinkedTreePlan(dirs.commonDir, baseSha);
  if (plan === undefined) return false;
  return writeLinkedCheckout({ commonDir: dirs.commonDir, worktreePath, branchRef, createBranch: true, commitSha: baseSha, plan });
}

function tryExecGitSyncBody(initialCwd: string, callerArgs: readonly string[]): string | undefined {
  if (!isSystemGitActive() || hasGitEnvOverride() || !hasBenignGitConfigEnv()) {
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
    if (rest.length === 2 && rest[1] === '--absolute-git-dir') {
      const dirs = resolveLocalGitDirsSync(cwd);
      return dirs !== undefined ? `${dirs.gitDir}\n` : undefined;
    }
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
    if (target !== undefined) {
      if (target.endsWith('^{tree}')) {
        const baseRef = target.slice(0, -'^{tree}'.length);
        if (!baseRef.includes(':') && !baseRef.includes('^') && !baseRef.includes('~')) {
          const sha = tryResolveLooseCommitSync(cwd, baseRef);
          const dirs = resolveLocalGitDirsSync(cwd);
          const objectsDirs = dirs === undefined ? undefined : resolveObjectsDirs(dirs.commonDir);
          const tree = sha !== undefined && objectsDirs !== undefined ? readLooseCommitTreeInDirs(objectsDirs, sha) : undefined;
          if (tree !== undefined) return `${tree}\n`;
        }
        return undefined;
      }
      const fpSuffix = target.endsWith('^1') || target.endsWith('~1') ? 2 : target.endsWith('^') ? 1 : 0;
      if (fpSuffix > 0 && !target.includes(':')) {
        const baseRef = target.slice(0, -fpSuffix);
        if (!baseRef.includes('^') && !baseRef.includes('~')) {
          const sha = tryResolveLooseCommitSync(cwd, baseRef);
          const dirs = resolveLocalGitDirsSync(cwd);
          const objectsDirs = dirs === undefined ? undefined : resolveObjectsDirs(dirs.commonDir);
          if (sha !== undefined && dirs !== undefined && objectsDirs !== undefined) {
            if (statSync(join(dirs.commonDir, 'shallow'), { throwIfNoEntry: false }) !== undefined) return undefined;
            const graftPath = join(dirs.commonDir, 'info', 'grafts');
            if (statSync(graftPath, { throwIfNoEntry: false })?.isFile()) {
              try {
                for (const line of readFileSync(graftPath, 'utf8').split(/\r?\n/)) {
                  const parts = line.trim().split(/\s+/).filter(Boolean);
                  if (parts[0] === sha) {
                    return parts[1] !== undefined ? `${parts[1]}\n` : undefined;
                  }
                }
              } catch {
                return undefined;
              }
            }
            const parents = readLooseCommitParentsInDirs(objectsDirs, sha);
            if (parents?.[0] !== undefined) return `${parents[0]}\n`;
          }
        }
        return undefined;
      }
      if (target.includes(':')) {
        return tryRevParseColonTargetSync(cwd, target);
      }
      const commitRef = target.endsWith('^{commit}') ? target.slice(0, -'^{commit}'.length) : target;
      if (!commitRef.includes(':') && !commitRef.includes('^') && !commitRef.includes('~')) {
        const sha = tryResolveLooseCommitSync(cwd, commitRef);
        if (sha !== undefined) return `${sha}\n`;
        if (!target.endsWith('^{commit}') && /^[A-Za-z0-9._/-]+$/.test(commitRef) && !commitRef.includes('..')) {
          const dirs = resolveLocalGitDirsSync(cwd);
          const objectsDirs = dirs === undefined || hasPackedRefsTurnSync(dirs.commonDir) ? undefined : resolveObjectsDirs(dirs.commonDir);
          if (dirs !== undefined && objectsDirs !== undefined) {
            const tagRefPath = commitRef.startsWith('refs/') ? join(dirs.commonDir, commitRef) : join(dirs.commonDir, 'refs', 'tags', commitRef);
            if (statSync(tagRefPath, { throwIfNoEntry: false })?.isFile()) {
              try {
                const tagSha = readFileSync(tagRefPath, 'utf8').trim();
                const rawTag = tryReadLooseObjectFromDirs(objectsDirs, tagSha);
                if (rawTag !== undefined && rawTag.subarray(0, 4).toString('latin1') === 'tag ') {
                  return `${tagSha}\n`;
                }
              } catch {}
            }
          }
        }
      }
    }
    return undefined;
  }

  const blobSpec = sub === 'show' && rest.length === 2 && rest[1] !== undefined && rest[1].includes(':') && !rest[1].startsWith('-')
    ? rest[1]
    : (sub === 'cat-file' && rest.length === 3 && rest[1] === 'blob' && rest[2] !== undefined && rest[2].includes(':') && !rest[2].startsWith('-')
      ? rest[2]
      : undefined);
  if (blobSpec !== undefined) {
    const colon = blobSpec.indexOf(':');
    const revPart = blobSpec.slice(0, colon);
    const pathPart = blobSpec.slice(colon + 1);
    if (revPart !== '' && pathPart !== '' && !pathPart.startsWith('/')) {
      const dirs = resolveLocalGitDirsSync(cwd);
      const repoFmt = dirs === undefined ? undefined : detectRepoObjectFormatSync(dirs.commonDir);
      const objectsDirs = dirs === undefined ? undefined : resolveObjectsDirs(dirs.commonDir);
      const commitSha = dirs === undefined ? undefined : tryResolveLooseCommitSync(cwd, revPart);
      if (repoFmt !== undefined && objectsDirs !== undefined && commitSha !== undefined) {
        const treeSha = readLooseCommitTreeInDirs(objectsDirs, commitSha);
        const flat = treeSha === undefined ? undefined : flattenLooseGeneralTreeSync(objectsDirs, treeSha, repoFmt);
        const entry = flat?.get(pathPart);
        if (entry !== undefined && (entry.mode === 0o100644 || entry.mode === 0o100755)) {
          const bytes = readLooseBlobBytesInDirs(objectsDirs, entry.oid.toString('hex'), 262_144);
          if (bytes !== undefined) return bytes.toString('utf8');
        }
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
        if (dirs !== undefined && !hasPackedRefsTurnSync(dirs.commonDir)) {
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
      flags.includes('--porcelain=v2')
      && flags.includes('-z')
      && flags.includes('--branch')
      && flags.includes('--no-renames')
      && flags.includes('--untracked-files=all')
      && flags.length === 5
    ) {
      return tryStatusPorcelainV2AllSync(cwd);
    }
    if (
      (flags.includes('--porcelain') || flags.includes('--porcelain=v1'))
      && flags.every((f) => f === '--porcelain' || f === '--porcelain=v1' || f === '-z' || f === '--untracked-files=all' || f === '-uall' || f === '-u' || f === '--no-renames' || f === '--ignore-submodules=none' || f === '--ignored' || f === '--ignored=matching')
    ) {
      const hasIgnoredFlag = flags.includes('--ignored') || flags.includes('--ignored=matching');
      if (hasIgnoredFlag) {
        const dirs = resolveLocalGitDirsSync(cwd);
        if (dirs === undefined || !inspectWorktreeConfigSafetySync(dirs, env).safeForUntrackedList) {
          return undefined;
        }
        let canonicalCwd: string;
        try { canonicalCwd = realpathSync(cwd); } catch { return undefined; }
        if (statSync(join(canonicalCwd, '.gitignore'), { throwIfNoEntry: false }) !== undefined) {
          return undefined;
        }
      }
      const fastPorcelain = tryStatusPorcelainV1SimpleSync(cwd, flags.includes('-z'));
      if (fastPorcelain !== undefined) return fastPorcelain;
      const dirs = resolveLocalGitDirsSync(cwd);
      const headSha = tryResolveLooseCommitSync(cwd, 'HEAD');
      if (dirs !== undefined && headSha !== undefined && isCleanWorktreeAtHeadSync(cwd, dirs, headSha, env) !== undefined) {
        return '';
      }
    }
    return undefined;
  }

  if (sub === 'update-ref' && rest.length === 3 && rest[1] !== undefined && rest[2] !== undefined) {
    const deleteMode = rest[1] === '-d';
    const ref = deleteMode ? rest[2] : rest[1];
    if (
      ref !== undefined
      && (ref.startsWith('refs/heads/') || ref.startsWith('refs/remotes/'))
      && !ref.includes('..') && !ref.endsWith('.lock') && !/[~^:@\\*?[{\s]/.test(ref)
    ) {
      const dirs = resolveLocalGitDirsSync(cwd);
      if (dirs !== undefined && !hasPackedRefsTurnSync(dirs.commonDir)) {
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
          if (deleteMode) {
            try {
              if (statSync(refFile, { throwIfNoEntry: false })?.isFile()) {
                unlinkSync(refFile);
              }
              return '';
            } catch {}
          } else {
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
    }
    return undefined;
  }

  if (sub === 'branch' && rest.length === 2 && rest[1] === '--list') {
    const dirs = resolveLocalGitDirsSync(cwd);
    if (dirs !== undefined && !hasPackedRefsTurnSync(dirs.commonDir)) {
      const headsRoot = join(dirs.commonDir, 'refs', 'heads');
      const branches: string[] = [];
      const collectHeads = (dirPath: string, prefix: string): boolean => {
        const st = lstatSync(dirPath, { throwIfNoEntry: false });
        if (st === undefined) return true;
        if (!st.isDirectory()) return false;
        let entries;
        try { entries = readdirSync(dirPath, { withFileTypes: true }); } catch { return false; }
        for (const entry of entries) {
          if (entry.name.endsWith('.lock')) return false;
          const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
          const full = join(dirPath, entry.name);
          if (entry.isDirectory()) {
            if (!collectHeads(full, rel)) return false;
          } else if (entry.isFile()) {
            let raw = '';
            try { raw = readFileSync(full, 'utf8').trim(); } catch { return false; }
            if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(raw) && !raw.startsWith('ref: refs/')) return false;
            branches.push(rel);
          } else {
            return false;
          }
        }
        return true;
      };
      if (collectHeads(headsRoot, '')) {
        let headRaw = '';
        try { headRaw = readFileSync(join(dirs.gitDir, 'HEAD'), 'utf8').replace(/\r?\n$/, ''); } catch { return undefined; }
        const currentBranch = headRaw.startsWith('ref: refs/heads/') ? headRaw.slice('ref: refs/heads/'.length) : undefined;
        const otherWorktreeBranches = new Set<string>();
        if (dirs.gitDir !== dirs.commonDir) {
          try {
            const pHead = readFileSync(join(dirs.commonDir, 'HEAD'), 'utf8').replace(/\r?\n$/, '');
            if (pHead.startsWith('ref: refs/heads/')) otherWorktreeBranches.add(pHead.slice('ref: refs/heads/'.length));
          } catch { return undefined; }
        }
        const wtBase = join(dirs.commonDir, 'worktrees');
        if (statSync(wtBase, { throwIfNoEntry: false })?.isDirectory()) {
          try {
            for (const wtName of readdirSync(wtBase)) {
              const wtDir = join(wtBase, wtName);
              if (realpathSync(wtDir) === dirs.gitDir) continue;
              const h = readFileSync(join(wtDir, 'HEAD'), 'utf8').replace(/\r?\n$/, '');
              if (h.startsWith('ref: refs/heads/')) otherWorktreeBranches.add(h.slice('ref: refs/heads/'.length));
            }
          } catch { return undefined; }
        }
        branches.sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
        return branches
          .map((b) => `${b === currentBranch ? '* ' : otherWorktreeBranches.has(b) ? '+ ' : '  '}${b}\n`)
          .join('');
      }
    }
    return undefined;
  }

  if (sub === 'branch' && rest.length === 3 && rest[1] === '--list' && rest[2] !== undefined) {
    const branch = rest[2];
    if (isSimpleValidBranchName(branch) && !/[*?[\]\\]/.test(branch)) {
      const dirs = resolveLocalGitDirsSync(cwd);
      if (dirs !== undefined && !hasPackedRefsTurnSync(dirs.commonDir)) {
        const refFile = join(dirs.commonDir, 'refs', 'heads', branch);
        if (!statSync(refFile, { throwIfNoEntry: false })?.isFile()) return '';
        let headRaw = '';
        try { headRaw = readFileSync(join(dirs.gitDir, 'HEAD'), 'utf8').replace(/\r?\n$/, ''); } catch { return undefined; }
        const targetRef = `ref: refs/heads/${branch}`;
        if (headRaw === targetRef) return `* ${branch}\n`;
        let checkedOutElsewhere = false;
        if (dirs.gitDir !== dirs.commonDir) {
          try {
            if (readFileSync(join(dirs.commonDir, 'HEAD'), 'utf8').replace(/\r?\n$/, '') === targetRef) {
              checkedOutElsewhere = true;
            }
          } catch {
            return undefined;
          }
        }
        if (!checkedOutElsewhere) {
          const wtBase = join(dirs.commonDir, 'worktrees');
          if (statSync(wtBase, { throwIfNoEntry: false })?.isDirectory()) {
            try {
              for (const wtName of readdirSync(wtBase)) {
                const wtDir = join(wtBase, wtName);
                if (realpathSync(wtDir) === dirs.gitDir) continue;
                const h = readFileSync(join(wtDir, 'HEAD'), 'utf8').replace(/\r?\n$/, '');
                if (h === targetRef) {
                  checkedOutElsewhere = true;
                  break;
                }
              }
            } catch {
              return undefined;
            }
          }
        }
        return `${checkedOutElsewhere ? '+ ' : '  '}${branch}\n`;
      }
    }
    if (branch.endsWith('/*')) {
      const prefix = branch.slice(0, -2);
      if (isSimpleValidBranchName(prefix) && !/[*?[\]\\]/.test(prefix)) {
        const dirs = resolveLocalGitDirsSync(cwd);
        if (dirs !== undefined && !hasPackedRefsTurnSync(dirs.commonDir)) {
          const hasAnyRefFile = (dir: string): boolean => {
            const st = statSync(dir, { throwIfNoEntry: false });
            if (st === undefined) return false;
            if (!st.isDirectory()) return true;
            for (const entry of readdirSync(dir, { withFileTypes: true })) {
              if (entry.isDirectory()) {
                if (hasAnyRefFile(join(dir, entry.name))) return true;
              } else {
                return true;
              }
            }
            return false;
          };
          if (!hasAnyRefFile(join(dirs.commonDir, 'refs', 'heads', prefix))) return '';
        }
      }
    }
    return undefined;
  }

  if (sub === 'merge-base') {
    const mbRes = tryExecMergeBaseSync(cwd, rest.slice(1));
    if (mbRes?.exitCode === 0) return mbRes.stdout;
    return undefined;
  }

  if (
    sub === 'init'
    && ['darwin', 'linux', 'win32'].includes(process.platform)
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
      for (const dir of ['objects/pack', 'refs/heads', 'refs/tags']) {
        mkdirSync(join(dotGit, dir), { recursive: true });
      }
      writeFileSync(join(dotGit, 'HEAD'), `ref: refs/heads/${branch}\n`);
      const darwinLines = process.platform === 'darwin' ? '\tignorecase = true\n\tprecomposeunicode = true\n' : '';
      const repoVer = objectFormat === 'sha256' ? '1' : '0';
      const extLines = objectFormat === 'sha256' ? '[extensions]\n\tobjectformat = sha256\n' : '';
      writeFileSync(
        join(dotGit, 'config'),
        bare
          ? `[core]\n\trepositoryformatversion = ${repoVer}\n\tfilemode = ${process.platform === 'win32' ? 'false\n\tignorecase = true' : 'true'}\n\tbare = true\n${darwinLines}${extLines}`
          : `[core]\n\trepositoryformatversion = ${repoVer}\n\tfilemode = ${process.platform === 'win32' ? 'false\n\tignorecase = true' : 'true'}\n\tbare = false\n\tlogallrefupdates = true\n${darwinLines}${extLines}`,
      );
      clearSyncTurnGitCache();
      return quiet ? '' : `Initialized empty Git repository in ${realpathSync(dotGit)}/\n`;
    } catch {
      return undefined;
    }
  }

  if (sub === 'config') return tryExecLocalGitConfig(cwd, rest);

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
    const freshConfig = trackConfigRead(dirs.commonDir);
    if (userAttributesMayApply(canonicalCwd, dirs.commonDir, env)) return undefined;
    if (isStageAll) {
      return tryStageAllSync(canonicalCwd, dirs, env) ? '' : undefined;
    }
    const listings: DirListings = new Map();
    const rawFiles = rest[1] === '--' ? rest.slice(2) : rest.slice(1);
    if (
      rawFiles.length >= 1 && rawFiles.length <= 8
      && rawFiles.every((f) => (
        !f.startsWith('-') && !f.startsWith('/') && !f.endsWith('/')
        && !/[\0\r\n*?[\\:]/.test(f) && f === f.normalize('NFC')
        && f.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..' && seg !== '.git' && seg !== '.gitignore' && seg !== '.gitattributes')
      ))
    ) {
      if (tryStageRegularFilesSync(canonicalCwd, dirs, rawFiles, env, listings)) return '';
    }
    return tryExtendedAddSync(canonicalCwd, dirs, rest.slice(1), env, listings, freshConfig);
  }

  if (sub === 'commit' && !env.GIT_AUTHOR_DATE && !env.GIT_COMMITTER_DATE) {
    const commit = parseCommitArgs(rest, true);
    if (commit === undefined) return undefined;
    const { quiet, allTracked, allowEmpty, noVerify, amend, cleanMsg } = commit;
    const dirs = resolveLocalGitDirsSync(cwd);
    if (dirs === undefined) return undefined;
    let localCfg: string;
    try { localCfg = readFileSync(join(dirs.commonDir, 'config'), 'utf8'); } catch { return undefined; }
    const repoFmt = detectRepoObjectFormatSync(dirs.commonDir);
    if (localCfg === '' || !/^\s*bare\s*=\s*false\s*$/im.test(localCfg) || repoFmt === undefined) {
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
    const sha = amend
      ? (allTracked ? undefined : tryCommitGeneralStagedIndexSync(dirs, repoFmt, {
        message: cleanMsg, allowEmpty: true, amend: true, authorName, authorEmail, committerName, committerEmail,
      }))
      : allTracked
        ? (tryCommitAllLooseSync(cwd, {
          message: cleanMsg, allowEmpty, onlyTracked: true, authorName, authorEmail, committerName, committerEmail,
        }) ?? tryCommitAllTrackedGeneralSync(cwd, dirs, repoFmt, {
          message: cleanMsg, allowEmpty, authorName, authorEmail, committerName, committerEmail,
        }))
        : (repoFmt === 'sha1'
          ? (tryCommitStagedIndexLooseSync(dirs, {
            message: cleanMsg, allowEmpty, authorName, authorEmail, committerName, committerEmail,
          }) ?? tryCommitGeneralStagedIndexSync(dirs, repoFmt, {
            message: cleanMsg, allowEmpty, amend: false, authorName, authorEmail, committerName, committerEmail,
          }))
          : tryCommitGeneralStagedIndexSync(dirs, repoFmt, {
            message: cleanMsg, allowEmpty, amend: false, authorName, authorEmail, committerName, committerEmail,
          }));
    if (sha === undefined) return undefined;
    return quiet ? '' : `[commit ${sha.slice(0, 7)}] ${cleanMsg.split('\n', 1)[0] ?? ''}\n`;
  }

  if (sub === 'checkout' || sub === 'switch') {
    return tryFastCheckoutOrSwitchSync(cwd, rest, env, inlineHooksNull);
  }

  if (sub === 'branch' && rest[1] === '-m' && (rest.length === 3 || rest.length === 4)) {
    const dirs = resolveLocalGitDirsSync(cwd);
    if (dirs === undefined || hasPackedRefsTurnSync(dirs.commonDir)) {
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
    const headsToUpdate: string[] = [];
    if (headRaw === `ref: refs/heads/${oldBranch}`) {
      headsToUpdate.push(join(dirs.gitDir, 'HEAD'));
    }
    const wtBase = join(dirs.commonDir, 'worktrees');
    if (statSync(wtBase, { throwIfNoEntry: false })?.isDirectory()) {
      try {
        for (const wtName of readdirSync(wtBase)) {
          const wtDir = join(wtBase, wtName);
          if (realpathSync(wtDir) === dirs.gitDir) continue;
          const wtHeadPath = join(wtDir, 'HEAD');
          if (statSync(`${wtHeadPath}.lock`, { throwIfNoEntry: false }) !== undefined) return undefined;
          const h = readFileSync(wtHeadPath, 'utf8').replace(/\r?\n$/, '');
          if (h === `ref: refs/heads/${oldBranch}`) headsToUpdate.push(wtHeadPath);
        }
      } catch {
        return undefined;
      }
    }
    if (dirs.gitDir !== dirs.commonDir) {
      try {
        const primaryHeadPath = join(dirs.commonDir, 'HEAD');
        if (statSync(`${primaryHeadPath}.lock`, { throwIfNoEntry: false }) !== undefined) return undefined;
        const primaryH = readFileSync(primaryHeadPath, 'utf8').replace(/\r?\n$/, '');
        if (primaryH === `ref: refs/heads/${oldBranch}`) headsToUpdate.push(primaryHeadPath);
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
      for (const headPath of headsToUpdate) {
        writeFileSync(headPath, `ref: refs/heads/${newBranch}\n`);
      }
      return '';
    } catch {
      return undefined;
    }
  }

  if (
    sub === 'branch'
    && (rest.length === 2 || rest.length === 3)
    && rest[1] !== undefined && !rest[1].startsWith('-')
    && (rest[2] === undefined || !rest[2].startsWith('-'))
  ) {
    const newBranch = rest[1];
    const startPoint = rest[2] ?? 'HEAD';
    if (!isSimpleValidBranchName(newBranch)) return undefined;
    const dirs = resolveLocalGitDirsSync(cwd);
    if (dirs === undefined || hasPackedRefsTurnSync(dirs.commonDir)) return undefined;
    if (!inlineHooksNull && inspectGlobalHooksOrGpgSync(env).hasHooksPath) return undefined;
    if (!inlineHooksNull && statSync(join(dirs.commonDir, 'hooks', 'reference-transaction'), { throwIfNoEntry: false }) !== undefined) {
      return undefined;
    }
    const targetFile = join(dirs.commonDir, 'refs', 'heads', newBranch);
    if (lstatSync(targetFile, { throwIfNoEntry: false }) !== undefined || statSync(`${targetFile}.lock`, { throwIfNoEntry: false }) !== undefined) {
      return undefined;
    }
    const sha = tryResolveLooseCommitSync(cwd, startPoint);
    if (sha === undefined) return undefined;
    try {
      mkdirSync(dirname(targetFile), { recursive: true });
      writeFileSync(targetFile, `${sha}\n`);
      return '';
    } catch {
      return undefined;
    }
  }

  if (
    sub === 'branch'
    && rest[1] === '-f'
    && (rest.length === 3 || rest.length === 4)
    && rest[2] !== undefined && !rest[2].startsWith('-')
    && (rest[3] === undefined || !rest[3].startsWith('-'))
  ) {
    const forceBranch = rest[2];
    const startPoint = rest[3] ?? 'HEAD';
    if (!isSimpleValidBranchName(forceBranch)) return undefined;
    const dirs = resolveLocalGitDirsSync(cwd);
    if (dirs === undefined || hasPackedRefsTurnSync(dirs.commonDir)) return undefined;
    if (!inlineHooksNull && inspectGlobalHooksOrGpgSync(env).hasHooksPath) return undefined;
    if (!inlineHooksNull && statSync(join(dirs.commonDir, 'hooks', 'reference-transaction'), { throwIfNoEntry: false }) !== undefined) {
      return undefined;
    }
    const targetFile = join(dirs.commonDir, 'refs', 'heads', forceBranch);
    const existingSt = lstatSync(targetFile, { throwIfNoEntry: false });
    if ((existingSt !== undefined && !existingSt.isFile()) || statSync(`${targetFile}.lock`, { throwIfNoEntry: false }) !== undefined) {
      return undefined;
    }
    const checkedOutRef = `ref: refs/heads/${forceBranch}`;
    try {
      if (readFileSync(join(dirs.gitDir, 'HEAD'), 'utf8').trim() === checkedOutRef) return undefined;
      if (dirs.gitDir !== dirs.commonDir && readFileSync(join(dirs.commonDir, 'HEAD'), 'utf8').trim() === checkedOutRef) {
        return undefined;
      }
      const wtBase = join(dirs.commonDir, 'worktrees');
      if (statSync(wtBase, { throwIfNoEntry: false })?.isDirectory()) {
        for (const wt of readdirSync(wtBase)) {
          let wtHead = '';
          try { wtHead = readFileSync(join(wtBase, wt, 'HEAD'), 'utf8').trim(); } catch {}
          if (wtHead === checkedOutRef) return undefined;
        }
      }
      const sha = tryResolveLooseCommitSync(cwd, startPoint);
      if (sha === undefined) return undefined;
      mkdirSync(dirname(targetFile), { recursive: true });
      writeFileSync(targetFile, `${sha}\n`);
      return '';
    } catch {
      return undefined;
    }
  }

  if (
    sub === 'tag'
    && (rest.length === 2 || rest.length === 3)
    && rest[1] !== undefined && !rest[1].startsWith('-')
    && (rest[2] === undefined || !rest[2].startsWith('-'))
  ) {
    const tagName = rest[1];
    const targetRev = rest[2] ?? 'HEAD';
    if (!isSimpleValidBranchName(tagName)) return undefined;
    const dirs = resolveLocalGitDirsSync(cwd);
    if (dirs === undefined || hasPackedRefsTurnSync(dirs.commonDir)) return undefined;
    if (!inlineHooksNull && inspectGlobalHooksOrGpgSync(env).hasHooksPath) return undefined;
    if (!inlineHooksNull && statSync(join(dirs.commonDir, 'hooks', 'reference-transaction'), { throwIfNoEntry: false }) !== undefined) {
      return undefined;
    }
    const tagFile = join(dirs.commonDir, 'refs', 'tags', tagName);
    if (lstatSync(tagFile, { throwIfNoEntry: false }) !== undefined || statSync(`${tagFile}.lock`, { throwIfNoEntry: false }) !== undefined) {
      return undefined;
    }
    const sha = tryResolveLooseCommitSync(cwd, targetRev);
    if (sha === undefined) return undefined;
    try {
      mkdirSync(dirname(tagFile), { recursive: true });
      writeFileSync(tagFile, `${sha}\n`);
      return '';
    } catch {
      return undefined;
    }
  }

  if (sub === 'restore' && rest.length >= 2) {
    const relPaths: string[] = [];
    let afterDashDash = false;
    let validRestoreArgs = true;
    for (let i = 1; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) { validRestoreArgs = false; break; }
      if (!afterDashDash && arg === '--') { afterDashDash = true; continue; }
      if (!afterDashDash && arg.startsWith('-')) { validRestoreArgs = false; break; }
      if (
        arg === '' || arg.startsWith('/') || arg.includes('\\') || /[*?[\]]/.test(arg)
        || arg.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
      ) {
        validRestoreArgs = false;
        break;
      }
      relPaths.push(arg);
    }
    if (validRestoreArgs && relPaths.length >= 1 && relPaths.length <= 16) {
      const dirs = resolveLocalGitDirsSync(cwd);
      if (
        dirs !== undefined
        && statSync(join(dirs.gitDir, 'index.lock'), { throwIfNoEntry: false }) === undefined
        && statSync(join(dirs.gitDir, 'MERGE_HEAD'), { throwIfNoEntry: false }) === undefined
      ) {
        let canonicalCwd: string | undefined;
        try { canonicalCwd = realpathSync(cwd); } catch {}
        const isRoot = canonicalCwd !== undefined && (dirs.gitDir === dirs.commonDir
          ? basename(dirs.commonDir) === '.git' && dirname(dirs.commonDir) === canonicalCwd
          : lstatSync(join(canonicalCwd, '.git'), { throwIfNoEntry: false })?.isFile() === true);
        const commonState = getSyncTurnCommonDirState(dirs.commonDir);
        const repoFmt = commonState.objectFormat;
        const localCfg = commonState.rawConfig;
        const objectsDirs = commonState.objectsDirs;
        const indexPath = join(dirs.gitDir, 'index');
        if (
          isRoot && canonicalCwd !== undefined && repoFmt !== undefined && objectsDirs !== undefined
          && localCfg !== '' && /^\s*bare\s*=\s*false\s*$/im.test(localCfg)
          && !unsafeLocalTreeConfig.test(localCfg)
          && statSync(join(canonicalCwd, '.gitattributes'), { throwIfNoEntry: false }) === undefined
          && statSync(indexPath, { throwIfNoEntry: false })?.isFile()
        ) {
          let parsed: GeneralIndexEntry[] | undefined;
          try { parsed = parseGeneralDircV2Index(readFileSync(indexPath), repoFmt); } catch {}
          if (parsed !== undefined && parsed.every((e) => e.stage === 0)) {
            const byPath = new Map<string, GeneralIndexEntry>();
            for (const entry of parsed) byPath.set(entry.path, entry);
            const updates: { readonly full: string; readonly bytes: Buffer; readonly mode: number }[] = [];
            if (needsWindowsAttributes(dirs, canonicalCwd, relPaths, [...byPath.keys()])) return undefined;
            let restoreSafe = true;
            for (const rel of relPaths) {
              const entry = byPath.get(rel);
              if (entry === undefined || (entry.mode !== 0o100644 && entry.mode !== 0o100755)) {
                restoreSafe = false;
                break;
              }
              const parts = rel.split('/');
              let curParent = canonicalCwd;
              for (let p = 0; p < parts.length - 1; p++) {
                const seg = parts[p];
                if (seg === undefined) break;
                curParent = join(curParent, seg);
                const pst = lstatSync(curParent, { throwIfNoEntry: false });
                if (pst !== undefined && !pst.isDirectory()) {
                  restoreSafe = false;
                  break;
                }
              }
              if (!restoreSafe) break;
              const full = join(canonicalCwd, rel);
              const existing = lstatSync(full, { throwIfNoEntry: false });
              if (existing !== undefined && existing.isDirectory()) {
                restoreSafe = false;
                break;
              }
              const bytes = readLooseBlobBytesInDirs(objectsDirs, entry.oid.toString('hex'), 262_144);
              if (bytes === undefined) {
                restoreSafe = false;
                break;
              }
              updates.push({ full, bytes, mode: entry.mode === 0o100755 ? 0o755 : 0o644 });
            }
            if (restoreSafe) {
              try {
                for (const u of updates) {
                  mkdirSync(dirname(u.full), { recursive: true });
                  if (lstatSync(u.full, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(u.full);
                  writeFileSync(u.full, u.bytes, { mode: u.mode });
                }
                if (writeGeneralDircV2Index(indexPath, parsed, repoFmt, canonicalCwd)) {
                  return '';
                }
              } catch {
                return undefined;
              }
            }
          }
        }
      }
    }
    return undefined;
  }

  if (
    sub === 'branch'
    && rest[1] === '-D'
    && (
      (rest.length === 3 && rest[2] !== undefined && !rest[2].startsWith('-'))
      || (rest.length === 4 && rest[2] === '--' && rest[3] !== undefined)
    )
  ) {
    const delBranch = rest.length === 4 ? rest[3] : rest[2];
    if (delBranch === undefined || !isSimpleValidBranchName(delBranch)) return undefined;
    const dirs = resolveLocalGitDirsSync(cwd);
    if (dirs === undefined || hasPackedRefsTurnSync(dirs.commonDir)) return undefined;
    if (!inlineHooksNull && inspectGlobalHooksOrGpgSync(env).hasHooksPath) return undefined;
    if (!inlineHooksNull && statSync(join(dirs.commonDir, 'hooks', 'reference-transaction'), { throwIfNoEntry: false }) !== undefined) {
      return undefined;
    }
    let cfg = '';
    try { cfg = readFileSync(join(dirs.commonDir, 'config'), 'utf8'); } catch { return undefined; }
    if (/\[(?:include|includeIf)\b/i.test(cfg) || cfg.includes(`[branch "${delBranch}"]`)) return undefined;
    const targetFile = join(dirs.commonDir, 'refs', 'heads', delBranch);
    if (!lstatSync(targetFile, { throwIfNoEntry: false })?.isFile() || statSync(`${targetFile}.lock`, { throwIfNoEntry: false }) !== undefined) {
      return undefined;
    }
    let sha = '';
    try { sha = readFileSync(targetFile, 'utf8').trim(); } catch { return undefined; }
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) return undefined;
    const checkedOutRef = `ref: refs/heads/${delBranch}`;
    try {
      if (readFileSync(join(dirs.commonDir, 'HEAD'), 'utf8').trim() === checkedOutRef) return undefined;
      const wtBase = join(dirs.commonDir, 'worktrees');
      if (statSync(wtBase, { throwIfNoEntry: false })?.isDirectory()) {
        for (const wt of readdirSync(wtBase)) {
          let wtHead = '';
          try { wtHead = readFileSync(join(wtBase, wt, 'HEAD'), 'utf8').trim(); } catch {}
          if (wtHead === checkedOutRef) return undefined;
        }
      }
    } catch {
      return undefined;
    }
    unlinkSync(targetFile);
    const logFile = join(dirs.commonDir, 'logs', 'refs', 'heads', delBranch);
    if (lstatSync(logFile, { throwIfNoEntry: false })?.isFile()) unlinkSync(logFile);
    return `Deleted branch ${delBranch} (was ${sha.slice(0, 7)}).\n`;
  }

  if (sub === 'for-each-ref' && rest.length === 3 && rest[1] === '--format=%(refname)' && rest[2]?.startsWith('refs/heads/')) {
    const branchSuffix = rest[2].slice('refs/heads/'.length);
    if (!isSimpleValidBranchName(branchSuffix)) return undefined;
    const dirs = resolveLocalGitDirsSync(cwd);
    if (dirs === undefined || hasPackedRefsTurnSync(dirs.commonDir)) return undefined;
    const refPath = join(dirs.commonDir, rest[2]);
    const st = lstatSync(refPath, { throwIfNoEntry: false });
    if (st === undefined) return '';
    if (!st.isFile()) return undefined;
    try {
      const sha = readFileSync(refPath, 'utf8').trim();
      return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha) ? `${rest[2]}\n` : undefined;
    } catch {
      return undefined;
    }
  }

  if (sub === 'remote') {
    if (rest.length === 1) {
      const dirs = resolveLocalGitDirsSync(cwd);
      if (dirs === undefined) return undefined;
      let cfg = '';
      try { cfg = readFileSync(join(dirs.commonDir, 'config'), 'utf8'); } catch { return undefined; }
      if (/\[(?:include|includeIf)\b/i.test(cfg)) return undefined;
      const names: string[] = [];
      for (const rawLine of cfg.split(/\r?\n/)) {
        const m = /^\s*\[remote\s+"([^"\\]+)"\]\s*$/i.exec(rawLine);
        if (m?.[1] !== undefined && !names.includes(m[1])) names.push(m[1]);
      }
      return names.length === 0 ? '' : `${names.join('\n')}\n`;
    }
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
      if (dirs === undefined || hasPackedRefsTurnSync(dirs.commonDir)) {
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
      if (arg === undefined) { ffOnly = false; break; }
      if (arg === '--ff-only') ffOnly = true;
      else if (arg === '-q' || arg === '--quiet') quiet = true;
      else if (!arg.startsWith('-') && targetArg === undefined) targetArg = arg;
      else { ffOnly = false; break; }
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
      if (hasPackedRefsTurnSync(dirs.commonDir)) return undefined;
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
      if (!applyCleanTreeTransitionSync(canonicalCwd, dirs, objectsDirs, targetTree, cleanInfo, false)) return undefined;
      try {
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
      if (dirs === undefined || hasPackedRefsTurnSync(dirs.commonDir)) {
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
      if (/pushurl/i.test(localCfg)) return undefined;
      const originUrl = parsePlainLocalOrigin(localCfg);
      if (!originUrl || originUrl.includes('://') || !isAbsolute(originUrl)) return undefined;
      if (sharedConfigMayAffectOrigin(env, env.HOME ?? homedir())) return undefined;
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
          try {
            copyFileSync(srcPath, dstPath, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
          } catch (copyErr) {
            const code = typeof copyErr === 'object' && copyErr !== null && 'code' in copyErr ? (copyErr as { code?: unknown }).code : undefined;
            if (code === 'ENOENT') {
              mkdirSync(bucket, { recursive: true });
              copyFileSync(srcPath, dstPath, constants.COPYFILE_FICLONE);
            } else if (code !== 'EEXIST') {
              throw copyErr;
            }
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
      } finally {
        invalidateMutableSyncTurnGitState();
      }
    }
  }

  if (sub === 'fetch') {
    let quiet = false;
    const pos: string[] = [];
    for (let i = 1; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) return undefined;
      if (arg === '-q' || arg === '--quiet') quiet = true;
      else if (!arg.startsWith('-')) pos.push(arg);
      else return undefined;
    }
    void quiet;
    if (pos.length === 1 && pos[0] === 'origin') {
      const dirs = resolveLocalGitDirsSync(cwd);
      if (dirs === undefined || hasPackedRefsTurnSync(dirs.commonDir)) {
        return undefined;
      }
      let localCfg = '';
      try { localCfg = readFileSync(join(dirs.commonDir, 'config'), 'utf8'); } catch { return undefined; }
      const originUrl = parsePlainLocalOrigin(localCfg);
      if (!originUrl || originUrl.includes('://') || !isAbsolute(originUrl)) return undefined;
      if (sharedConfigMayAffectOrigin(env, env.HOME ?? homedir())) return undefined;
      if (!statSync(originUrl, { throwIfNoEntry: false })?.isDirectory()) return undefined;
      if (!statSync(join(originUrl, 'HEAD'), { throwIfNoEntry: false })?.isFile()) return undefined;
      if (statSync(join(originUrl, 'packed-refs'), { throwIfNoEntry: false }) !== undefined) return undefined;
      let originCfg = '';
      try { originCfg = readFileSync(join(originUrl, 'config'), 'utf8'); } catch { return undefined; }
      if (!/^\s*bare\s*=\s*true\s*$/im.test(originCfg) || /^\s*objectformat\s*=\s*(?!sha1\s*$)/im.test(originCfg) || /\[(?:include|includeIf)\b/i.test(originCfg)) {
        return undefined;
      }
      const originObjectsDirs = resolveObjectsDirs(originUrl);
      const localObjectsDirs = resolveObjectsDirs(dirs.commonDir);
      if (originObjectsDirs === undefined || localObjectsDirs === undefined) return undefined;
      const originHeadsRoot = join(originUrl, 'refs', 'heads');
      const remoteBranches: { readonly name: string; readonly sha: string }[] = [];
      const walkHeads = (dir: string, prefix: string): boolean => {
        if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return true;
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
          const full = join(dir, entry.name);
          if (entry.isDirectory()) {
            if (!walkHeads(full, rel)) return false;
          } else if (entry.isFile()) {
            if (entry.name.endsWith('.lock') || remoteBranches.length >= 16) return false;
            const sha = readFileSync(full, 'utf8').replace(/\r?\n$/, '');
            if (!/^[0-9a-f]{40}$/.test(sha)) return false;
            remoteBranches.push({ name: rel, sha });
          } else {
            return false;
          }
        }
        return true;
      };
      try {
        if (!walkHeads(originHeadsRoot, '')) return undefined;
      } catch {
        return undefined;
      }
      const hasLocalObj = (sha: string): boolean =>
        localObjectsDirs.some((d) => statSync(join(d, sha.slice(0, 2), sha.slice(2)), { throwIfNoEntry: false })?.isFile() === true);
      const findOriginObj = (sha: string): string | undefined => {
        for (const d of originObjectsDirs) {
          const p = join(d, sha.slice(0, 2), sha.slice(2));
          if (statSync(p, { throwIfNoEntry: false })?.isFile()) return p;
        }
        return undefined;
      };
      const toCopy = new Map<string, string>();
      const collectTree = (treeSha: string): boolean => {
        if (toCopy.size > 256) return false;
        if (hasLocalObj(treeSha) || toCopy.has(treeSha)) return true;
        const srcP = findOriginObj(treeSha);
        if (srcP === undefined) return false;
        toCopy.set(treeSha, srcP);
        const map = parseLooseTreeMapInDirs(originObjectsDirs, treeSha);
        if (map === undefined) return false;
        for (const [, entry] of map) {
          if (entry.mode === '040000') {
            if (!collectTree(entry.oid)) return false;
          } else if (entry.mode === '100644' || entry.mode === '100755' || entry.mode === '120000') {
            if (!hasLocalObj(entry.oid) && !toCopy.has(entry.oid)) {
              const bSrc = findOriginObj(entry.oid);
              if (bSrc === undefined) return false;
              toCopy.set(entry.oid, bSrc);
              if (toCopy.size > 256) return false;
            }
          } else {
            return false;
          }
        }
        return true;
      };
      const collectCommit = (cSha: string): boolean => {
        if (toCopy.size > 256) return false;
        if (hasLocalObj(cSha) || toCopy.has(cSha)) return true;
        const srcP = findOriginObj(cSha);
        if (srcP === undefined) return false;
        toCopy.set(cSha, srcP);
        const tSha = readLooseCommitTreeInDirs(originObjectsDirs, cSha);
        if (tSha === undefined || !collectTree(tSha)) return false;
        const parents = readLooseCommitParentsInDirs(originObjectsDirs, cSha);
        if (parents === undefined) return false;
        for (const p of parents) {
          if (!collectCommit(p)) return false;
        }
        return true;
      };
      for (const b of remoteBranches) {
        if (!collectCommit(b.sha)) return undefined;
      }
      try {
        for (const [oid, srcPath] of toCopy) {
          const bucket = join(dirs.commonDir, 'objects', oid.slice(0, 2));
          const dstPath = join(bucket, oid.slice(2));
          try {
            copyFileSync(srcPath, dstPath, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
          } catch (copyErr) {
            const code = typeof copyErr === 'object' && copyErr !== null && 'code' in copyErr ? (copyErr as { code?: unknown }).code : undefined;
            if (code === 'ENOENT') {
              mkdirSync(bucket, { recursive: true });
              copyFileSync(srcPath, dstPath, constants.COPYFILE_FICLONE);
            } else if (code !== 'EEXIST') {
              throw copyErr;
            }
          }
        }
        for (const b of remoteBranches) {
          const trackingFile = join(dirs.commonDir, 'refs', 'remotes', 'origin', b.name);
          if (statSync(`${trackingFile}.lock`, { throwIfNoEntry: false }) !== undefined) return undefined;
          mkdirSync(dirname(trackingFile), { recursive: true });
          writeFileSync(trackingFile, `${b.sha}\n`);
        }
        writeFileSync(
          join(dirs.gitDir, 'FETCH_HEAD'),
          remoteBranches.map((b) => `${b.sha}\tnot-for-merge\tbranch '${b.name}' of ${originUrl}\n`).join(''),
        );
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
      let existing = dirname(absTarget);
      while (lstatSync(existing, { throwIfNoEntry: false }) === undefined && existing !== dirname(existing)) existing = dirname(existing);
      if (!statSync(existing).isDirectory()) return undefined;
      const canonicalTarget = join(realpathSync(existing), absTarget.slice(existing.length));
      return tryAddLinkedWorktreeSync(cwd, canonicalTarget, detach ? null : (branch ?? null), baseSha) ? '' : undefined;
    } catch (error) {
      if (error instanceof LinkedWorktreeWriteError) throw error;
      return undefined;
    }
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
    let canonicalTarget: string;
    try {
      canonicalTarget = join(realpathSync(dirname(absTarget)), basename(absTarget));
    } catch {
      return undefined;
    }
    return tryRemoveLinkedWorktreeSync(cwd, canonicalTarget, { force }) ? '' : undefined;
  }

  if (sub === 'worktree' && rest.length === 2 && rest[1] === 'list') {
    const dirs = resolveLocalGitDirsSync(cwd);
    if (dirs === undefined || basename(dirs.commonDir) !== '.git') return undefined;
    if (hasPackedRefsTurnSync(dirs.commonDir)) return undefined;
    const objectsDirs = resolveObjectsDirs(dirs.commonDir);
    if (objectsDirs === undefined) return undefined;
    try {
      const cfg = readFileSync(join(dirs.commonDir, 'config'), 'utf8');
      if (!/^\s*bare\s*=\s*false\s*$/im.test(cfg)) return undefined;
      const rows: { readonly wtPath: string; readonly shortSha: string; readonly label: string }[] = [];
      const readRow = (wtPath: string, metaDir: string): boolean => {
        if (statSync(join(metaDir, 'locked'), { throwIfNoEntry: false }) !== undefined) return false;
        if (!statSync(wtPath, { throwIfNoEntry: false })?.isDirectory()) return false;
        const headRaw = readFileSync(join(metaDir, 'HEAD'), 'utf8').replace(/\r?\n$/, '');
        if (headRaw.startsWith('ref: refs/heads/')) {
          const branchName = headRaw.slice('ref: refs/heads/'.length);
          const sha = readFileSync(join(dirs.commonDir, 'refs', 'heads', branchName), 'utf8').replace(/\r?\n$/, '');
          if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha) || !isLooseCommitInDirs(objectsDirs, sha)) return false;
          rows.push({ wtPath, shortSha: sha.slice(0, 7), label: `[${branchName}]` });
          return true;
        }
        if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(headRaw) && isLooseCommitInDirs(objectsDirs, headRaw)) {
          rows.push({ wtPath, shortSha: headRaw.slice(0, 7), label: '(detached HEAD)' });
          return true;
        }
        return false;
      };
      const primaryRoot = realpathSync(dirname(dirs.commonDir));
      if (!readRow(primaryRoot, dirs.commonDir)) return undefined;
      const wtBase = join(dirs.commonDir, 'worktrees');
      if (statSync(wtBase, { throwIfNoEntry: false })?.isDirectory()) {
        for (const name of readdirSync(wtBase).sort()) {
          const entryDir = join(wtBase, name);
          if (!statSync(entryDir, { throwIfNoEntry: false })?.isDirectory()) continue;
          const gitdirRaw = readFileSync(join(entryDir, 'gitdir'), 'utf8').replace(/\r?\n$/, '');
          const wtDotGit = resolve(entryDir, gitdirRaw);
          if (basename(wtDotGit) !== '.git') return undefined;
          const wtRoot = realpathSync(dirname(wtDotGit));
          if (!readRow(wtRoot, entryDir)) return undefined;
        }
      }
      const maxPathLen = rows.reduce((m, r) => Math.max(m, r.wtPath.length), 0);
      return rows.map((r) => `${r.wtPath.padEnd(maxPathLen)}  ${r.shortSha} ${r.label}\n`).join('');
    } catch {
      return undefined;
    }
  }

  if (sub === 'worktree' && rest.length === 3 && rest[1] === 'list' && rest[2] === '--porcelain') {
    const dirs = resolveLocalGitDirsSync(cwd);
    if (dirs === undefined || basename(dirs.commonDir) !== '.git') return undefined;
    if (hasPackedRefsTurnSync(dirs.commonDir)) return undefined;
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

  if (sub === 'fsck' && rest.length === 2 && rest[1] === '--connectivity-only') {
    const dirs = resolveLocalGitDirsSync(cwd);
    if (dirs === undefined) return undefined;
    if (hasPackedRefsTurnSync(dirs.commonDir) || hasShallowTurnSync(dirs.commonDir) || hasReplaceRefsSync(dirs.commonDir)) {
      return undefined;
    }
    if (statSync(join(dirs.commonDir, 'info', 'grafts'), { throwIfNoEntry: false }) !== undefined) return undefined;
    const repoFmt = detectRepoObjectFormatSync(dirs.commonDir);
    const objectsDirs = resolveObjectsDirs(dirs.commonDir);
    if (repoFmt === undefined || objectsDirs === undefined) return undefined;
    const oidHexLen = repoFmt === 'sha256' ? 64 : 40;
    const oidByteLen = repoFmt === 'sha256' ? 32 : 20;
    const oidPattern = repoFmt === 'sha256' ? /^[0-9a-f]{64}$/ : /^[0-9a-f]{40}$/;
    for (const objDir of objectsDirs) {
      const packDir = join(objDir, 'pack');
      if (statSync(packDir, { throwIfNoEntry: false })?.isDirectory()) {
        try {
          if (readdirSync(packDir).some((n) => n.endsWith('.pack'))) return undefined;
        } catch {
          return undefined;
        }
      }
    }
    const verifiedTypes = new Map<string, 'blob' | 'tree' | 'commit' | 'tag'>();
    const verifyObject = (sha: string, expectedType?: 'blob' | 'tree' | 'commit' | 'tag', depth = 0): boolean => {
      if (depth > 64 || verifiedTypes.size > 512 || !oidPattern.test(sha)) return false;
      const prev = verifiedTypes.get(sha);
      if (prev !== undefined) return expectedType === undefined || prev === expectedType;
      const raw = tryReadLooseObjectFromDirs(objectsDirs, sha, 262_144);
      if (raw === undefined) return false;
      if (createHash(repoFmt).update(raw).digest('hex') !== sha) return false;
      const nul = raw.indexOf(0);
      if (nul < 0) return false;
      const hdr = raw.subarray(0, nul).toString('latin1');
      const sp = hdr.indexOf(' ');
      if (sp < 0) return false;
      const kind = hdr.slice(0, sp);
      if (Number(hdr.slice(sp + 1)) !== raw.length - nul - 1) return false;
      if (kind !== 'blob' && kind !== 'tree' && kind !== 'commit' && kind !== 'tag') return false;
      if (expectedType !== undefined && kind !== expectedType) return false;
      verifiedTypes.set(sha, kind);
      const body = raw.subarray(nul + 1);
      if (kind === 'blob') return true;
      if (kind === 'commit') {
        const headerEnd = body.indexOf('\n\n');
        const headerText = (headerEnd >= 0 ? body.subarray(0, headerEnd) : body).toString('latin1');
        let sawTree = false;
        for (const line of headerText.split('\n')) {
          if (line.startsWith('tree ')) {
            sawTree = true;
            if (!verifyObject(line.slice(5).trim(), 'tree', depth + 1)) return false;
          } else if (line.startsWith('parent ')) {
            if (!verifyObject(line.slice(7).trim(), 'commit', depth + 1)) return false;
          }
        }
        return sawTree;
      }
      if (kind === 'tag') {
        const headerEnd = body.indexOf('\n\n');
        const headerText = (headerEnd >= 0 ? body.subarray(0, headerEnd) : body).toString('latin1');
        let objSha: string | undefined;
        let objType: 'blob' | 'tree' | 'commit' | 'tag' | undefined;
        for (const line of headerText.split('\n')) {
          if (line.startsWith('object ')) objSha = line.slice(7).trim();
          else if (line.startsWith('type ')) {
            const t = line.slice(5).trim();
            if (t === 'blob' || t === 'tree' || t === 'commit' || t === 'tag') objType = t;
            else return false;
          }
        }
        return objSha !== undefined && objType !== undefined && verifyObject(objSha, objType, depth + 1);
      }
      let off = 0;
      while (off < body.length) {
        const spIdx = body.indexOf(0x20, off);
        const nulIdx = spIdx >= 0 ? body.indexOf(0x00, spIdx + 1) : -1;
        if (spIdx < 0 || nulIdx < 0 || nulIdx + 1 + oidByteLen > body.length) return false;
        const mode = body.subarray(off, spIdx).toString('latin1');
        const childHex = body.subarray(nulIdx + 1, nulIdx + 1 + oidByteLen).toString('hex');
        off = nulIdx + 1 + oidByteLen;
        if (mode === '40000') {
          if (!verifyObject(childHex, 'tree', depth + 1)) return false;
        } else if (mode === '100644' || mode === '100755' || mode === '120000') {
          if (!verifyObject(childHex, 'blob', depth + 1)) return false;
        } else if (mode !== '160000') {
          return false;
        }
      }
      return true;
    };
    const rootsToCheck = new Set<string>();
    const collectRefsInDir = (refDir: string): boolean => {
      if (!statSync(refDir, { throwIfNoEntry: false })?.isDirectory()) return true;
      let entries;
      try { entries = readdirSync(refDir, { withFileTypes: true }); } catch { return false; }
      for (const e of entries) {
        const full = join(refDir, e.name);
        if (e.isDirectory()) {
          if (!collectRefsInDir(full)) return false;
        } else if (e.isFile()) {
          let val = '';
          try { val = readFileSync(full, 'utf8').trim(); } catch { return false; }
          if (val.startsWith('ref: ')) continue;
          if (!oidPattern.test(val)) return false;
          rootsToCheck.add(val);
        }
      }
      return true;
    };
    const checkHeadFile = (headPath: string): boolean => {
      if (!statSync(headPath, { throwIfNoEntry: false })?.isFile()) return true;
      let raw = '';
      try { raw = readFileSync(headPath, 'utf8').trim(); } catch { return false; }
      if (raw.startsWith('ref: ')) {
        const target = join(dirs.commonDir, raw.slice(5));
        if (statSync(target, { throwIfNoEntry: false })?.isFile()) {
          let refSha = '';
          try { refSha = readFileSync(target, 'utf8').trim(); } catch { return false; }
          if (!oidPattern.test(refSha)) return false;
          rootsToCheck.add(refSha);
        }
        return true;
      }
      if (!oidPattern.test(raw)) return false;
      rootsToCheck.add(raw);
      return true;
    };
    if (!checkHeadFile(join(dirs.gitDir, 'HEAD')) || !checkHeadFile(join(dirs.commonDir, 'HEAD'))) return undefined;
    if (!collectRefsInDir(join(dirs.commonDir, 'refs'))) return undefined;
    if (dirs.gitDir !== dirs.commonDir && !collectRefsInDir(join(dirs.gitDir, 'refs'))) return undefined;
    const localObjRoot = join(dirs.commonDir, 'objects');
    if (statSync(localObjRoot, { throwIfNoEntry: false })?.isDirectory()) {
      let fanouts;
      try { fanouts = readdirSync(localObjRoot, { withFileTypes: true }); } catch { return undefined; }
      for (const f of fanouts) {
        if (!f.isDirectory() || !/^[0-9a-f]{2}$/.test(f.name)) continue;
        let files;
        try { files = readdirSync(join(localObjRoot, f.name), { withFileTypes: true }); } catch { return undefined; }
        for (const item of files) {
          if (!item.isFile() || item.name.length !== oidHexLen - 2) continue;
          rootsToCheck.add(`${f.name}${item.name}`);
        }
      }
    }
    for (const sha of rootsToCheck) {
      if (!verifyObject(sha)) return undefined;
    }
    return '';
  }

  return tryExecExtendedWave8GitSubcommandSync(cwd, rest, env, {
    inlineName,
    inlineEmail,
    inlineHooksNull,
    inlineGpgFalse,
  });
}

const readOnlySyncGitSubcommands: ReadonlySet<string> = new Set([
  'rev-parse', 'status', 'merge-base', 'diff', 'cat-file', 'show', 'ls-tree', 'rev-list', 'log', 'for-each-ref', 'fsck',
]);

function gitCommandIndex(callerArgs: readonly string[]): number {
  let idx = 0;
  while (
    callerArgs[idx] === '--no-replace-objects'
    || callerArgs[idx] === '--no-optional-locks'
    || callerArgs[idx] === '-c'
    || callerArgs[idx] === '-C'
  ) {
    idx += callerArgs[idx] === '-c' || callerArgs[idx] === '-C' ? 2 : 1;
  }
  return idx;
}

function isReadOnlyGitCall(callerArgs: readonly string[]): boolean {
  const idx = gitCommandIndex(callerArgs);
  const sub = callerArgs[idx];
  if (sub === undefined) return false;
  if (readOnlySyncGitSubcommands.has(sub)) return true;
  if (sub === 'symbolic-ref') return callerArgs.length - idx <= 2 || callerArgs[idx + 1] === '--quiet' || callerArgs[idx + 1] === '--short';
  if (sub === 'branch') return callerArgs[idx + 1] === '--list' || callerArgs[idx + 1] === '--show-current';
  if (sub === 'worktree') return callerArgs[idx + 1] === 'list';
  if (sub === 'remote') return callerArgs.length - idx === 1;
  return false;
}

export function tryExecGitSyncInProcess(
  cwd: string,
  callerArgs: readonly string[],
  envOverride?: NodeJS.ProcessEnv,
): string | undefined {
  const readOnly = isReadOnlyGitCall(callerArgs);
  if (!readOnly) invalidateMutableSyncTurnGitState(callerArgs);
  else scheduleSyncTurnGitCacheClear();
  try {
    return envOverride !== undefined
      ? withAmbientEnv(envOverride, () => tryExecGitSyncBody(cwd, callerArgs))
      : tryExecGitSyncBody(cwd, callerArgs);
  } finally {
    if (!readOnly) invalidateMutableSyncTurnGitState(callerArgs);
  }
}


interface GeneralIndexEntry {
  readonly path: string;
  readonly pathBuf: Buffer;
  readonly mode: number;
  readonly stage: 0 | 1 | 2 | 3;
  readonly oid: Buffer;
  readonly rawStat?: Buffer;
}

function parseGeneralDircV2Index(
  source: Buffer,
  repoFmt: 'sha1' | 'sha256',
): GeneralIndexEntry[] | undefined {
  const oidByteLen = repoFmt === 'sha256' ? 32 : 20;
  const flagsOffset = 40 + oidByteLen;
  const nameOffset = 42 + oidByteLen;
  if (source.length < 12 + oidByteLen || source.subarray(0, 4).toString('latin1') !== 'DIRC') return undefined;
  if (source.readUInt32BE(4) !== 2) return undefined;
  const trailerOffset = source.length - oidByteLen;
  const count = source.readUInt32BE(8);
  if (count > 128) return undefined;
  if (!createHash(repoFmt).update(source.subarray(0, trailerOffset)).digest().equals(source.subarray(trailerOffset))) {
    return undefined;
  }
  const entries: GeneralIndexEntry[] = [];
  let offset = 12;
  for (let i = 0; i < count; i++) {
    if (offset + nameOffset >= trailerOffset) return undefined;
    const mode = source.readUInt32BE(offset + 24);
    if (mode !== 0o100644 && mode !== 0o100755 && mode !== 0o120000 && mode !== 0o160000) return undefined;
    const flags = source.readUInt16BE(offset + flagsOffset);
    if ((flags & 0x4000) !== 0) return undefined;
    const stage = ((flags >> 12) & 0x3) as 0 | 1 | 2 | 3;
    const nulPos = source.indexOf(0, offset + nameOffset);
    if (nulPos < 0 || nulPos >= trailerOffset) return undefined;
    const pathBuf = Buffer.from(source.subarray(offset + nameOffset, nulPos));
    const path = pathBuf.toString('utf8');
    if (path.includes('\ufffd')) return undefined;
    const oid = Buffer.from(source.subarray(offset + 40, offset + 40 + oidByteLen));
    const rawStat = Buffer.from(source.subarray(offset, offset + 40));
    entries.push({ path, pathBuf, mode, stage, oid, rawStat });
    offset += ((nulPos - offset) + 8) & ~7;
  }
  return offset <= trailerOffset ? entries : undefined;
}

function statToRawHeaderSync(fullPath: string | undefined, mode: number): Buffer {
  const hdr = Buffer.alloc(40);
  if (fullPath !== undefined && mode !== 0o160000) {
    const st = lstatSync(fullPath, { bigint: true, throwIfNoEntry: false });
    if (st !== undefined) {
      hdr.writeUInt32BE(Number(st.ctimeNs / 1_000_000_000n) >>> 0, 0);
      hdr.writeUInt32BE(Number(st.ctimeNs % 1_000_000_000n) >>> 0, 4);
      hdr.writeUInt32BE(Number(st.mtimeNs / 1_000_000_000n) >>> 0, 8);
      hdr.writeUInt32BE(Number(st.mtimeNs % 1_000_000_000n) >>> 0, 12);
      hdr.writeUInt32BE(Number(st.dev & 0xffffffffn) >>> 0, 16);
      hdr.writeUInt32BE(Number(st.ino & 0xffffffffn) >>> 0, 20);
      hdr.writeUInt32BE(mode, 24);
      hdr.writeUInt32BE(Number(st.uid & 0xffffffffn) >>> 0, 28);
      hdr.writeUInt32BE(Number(st.gid & 0xffffffffn) >>> 0, 32);
      hdr.writeUInt32BE(Number(st.size & 0xffffffffn) >>> 0, 36);
      return hdr;
    }
  }
  hdr.writeUInt32BE(mode, 24);
  return hdr;
}

function writeGeneralDircV2Index(
  indexPath: string,
  entries: readonly GeneralIndexEntry[],
  repoFmt: 'sha1' | 'sha256',
  worktreeRoot?: string,
): boolean {
  const oidByteLen = repoFmt === 'sha256' ? 32 : 20;
  const flagsOffset = 40 + oidByteLen;
  const nameOffset = 42 + oidByteLen;
  const sorted = [...entries].sort((a, b) => Buffer.compare(a.pathBuf, b.pathBuf) || (a.stage - b.stage));
  const entryBuffers: Buffer[] = [];
  for (const item of sorted) {
    if (item.oid.length !== oidByteLen) throw new Error(`Invalid ${repoFmt} object ID length in index entry`);
    const entryLen = (nameOffset + item.pathBuf.length + 8) & ~7;
    const buf = Buffer.alloc(entryLen);
    const statBuf = item.rawStat !== undefined && item.rawStat.length === 40
      ? item.rawStat
      : statToRawHeaderSync(worktreeRoot === undefined ? undefined : join(worktreeRoot, item.path), item.mode);
    statBuf.copy(buf, 0);
    buf.writeUInt32BE(item.mode, 24);
    item.oid.copy(buf, 40);
    const flags = ((item.stage & 0x3) << 12) | Math.min(item.pathBuf.length, 0x0fff);
    buf.writeUInt16BE(flags, flagsOffset);
    item.pathBuf.copy(buf, nameOffset);
    entryBuffers.push(buf);
  }
  const serialized = serializeIndexV2(entryBuffers, repoFmt);
  writeFileSync(indexPath, Buffer.concat(serialized));
  return true;
}

function buildGeneralTreePayloadsSync(
  entries: readonly GeneralIndexEntry[],
  repoFmt: 'sha1' | 'sha256',
  payloads: Buffer[],
): Buffer | undefined {
  if (entries.some((e) => e.stage !== 0)) return undefined;
  if (entries.length === 0) {
    const emptyTree = Buffer.from('tree 0\0', 'latin1');
    payloads.push(emptyTree);
    return createHash(repoFmt).update(emptyTree).digest();
  }
  interface GeneralTreeNode {
    readonly dirs: Map<string, GeneralTreeNode>;
    readonly files: Map<string, GeneralIndexEntry>;
  }
  const root: GeneralTreeNode = { dirs: new Map(), files: new Map() };
  for (const item of entries) {
    const parts = item.path.split('/');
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
    cur.files.set(leaf, item);
  }
  const fmtTreeMode = (m: number): string => {
    if (m === 0o100755) return '100755';
    if (m === 0o120000) return '120000';
    if (m === 0o160000) return '160000';
    return '100644';
  };
  const encodeNode = (node: GeneralTreeNode): Buffer => {
    const items: { readonly sortKey: Buffer; readonly record: Buffer }[] = [];
    for (const [dirName, childNode] of node.dirs) {
      const childOid = encodeNode(childNode);
      items.push({
        sortKey: Buffer.from(`${dirName}/`, 'utf8'),
        record: Buffer.concat([Buffer.from(`40000 ${dirName}\0`, 'utf8'), childOid]),
      });
    }
    for (const [fileName, fileEntry] of node.files) {
      items.push({
        sortKey: Buffer.from(fileName, 'utf8'),
        record: Buffer.concat([Buffer.from(`${fmtTreeMode(fileEntry.mode)} ${fileName}\0`, 'utf8'), fileEntry.oid]),
      });
    }
    items.sort((a, b) => Buffer.compare(a.sortKey, b.sortKey));
    const body = Buffer.concat(items.map((item) => item.record));
    const treePayload = Buffer.concat([Buffer.from(`tree ${body.length}\0`, 'latin1'), body]);
    payloads.push(treePayload);
    return createHash(repoFmt).update(treePayload).digest();
  };
  return encodeNode(root);
}

function tryCommitGeneralStagedIndexSync(
  dirs: LocalGitDirs,
  repoFmt: 'sha1' | 'sha256',
  options: {
    readonly message: string;
    readonly allowEmpty: boolean;
    readonly amend: boolean;
    readonly pending?: { readonly entries: GeneralIndexEntry[]; readonly payloads: readonly Buffer[]; readonly worktreeRoot: string };
    readonly authorName: string;
    readonly authorEmail: string;
    readonly committerName: string;
    readonly committerEmail: string;
  },
): string | undefined {
  const oidHexLen = repoFmt === 'sha256' ? 64 : 40;
  if (hasPackedRefsTurnSync(dirs.commonDir)) return undefined;
  if (statSync(join(dirs.gitDir, 'index.lock'), { throwIfNoEntry: false }) !== undefined) return undefined;
  if (statSync(join(dirs.gitDir, 'MERGE_HEAD'), { throwIfNoEntry: false }) !== undefined) return undefined;
  const objectsDirs = resolveObjectsDirs(dirs.commonDir);
  if (objectsDirs === undefined) return undefined;
  let headRaw: string;
  try {
    headRaw = readFileSync(join(dirs.gitDir, 'HEAD'), 'utf8').replace(/\r?\n$/, '');
  } catch {
    return undefined;
  }
  let targetRefFile: string;
  let currentHeadSha: string | undefined;
  if (headRaw.startsWith('ref: ')) {
    const ref = headRaw.slice('ref: '.length);
    if (!ref.startsWith('refs/heads/') || ref.includes('..')) return undefined;
    targetRefFile = join(dirs.commonDir, ref);
    if (statSync(`${targetRefFile}.lock`, { throwIfNoEntry: false }) !== undefined) return undefined;
    try {
      const cur = readFileSync(targetRefFile, 'utf8').replace(/\r?\n$/, '');
      if (cur.length !== oidHexLen || !/^[0-9a-f]+$/.test(cur)) return undefined;
      currentHeadSha = cur;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') return undefined;
    }
  } else if (headRaw.length === oidHexLen && /^[0-9a-f]+$/.test(headRaw)) {
    targetRefFile = join(dirs.gitDir, 'HEAD');
    currentHeadSha = headRaw;
  } else {
    return undefined;
  }
  let commitParents: readonly string[] = [];
  let compareTreeSha: string | undefined;
  if (options.amend) {
    if (currentHeadSha === undefined) return undefined;
    const headParents = readLooseCommitParentsInDirs(objectsDirs, currentHeadSha);
    if (headParents === undefined) return undefined;
    commitParents = headParents;
  } else if (currentHeadSha !== undefined) {
    commitParents = [currentHeadSha];
    compareTreeSha = readLooseCommitTreeInDirs(objectsDirs, currentHeadSha);
    if (compareTreeSha === undefined) return undefined;
  }
  const indexPath = join(dirs.gitDir, 'index');
  let entries: GeneralIndexEntry[] = [];
  try {
    const parsed = options.pending?.entries ?? parseGeneralDircV2Index(readFileSync(indexPath), repoFmt);
    if (parsed === undefined) return undefined;
    entries = parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') return undefined;
  }
  for (const entry of options.pending === undefined ? entries : []) {
    if (entry.mode === 0o160000) continue;
    const hex = entry.oid.toString('hex');
    if (!objectsDirs.some((objDir) => existsSync(join(objDir, hex.slice(0, 2), hex.slice(2))))) {
      return undefined;
    }
  }
  const payloads: Buffer[] = [];
  const rootOid = buildGeneralTreePayloadsSync(entries, repoFmt, payloads);
  if (rootOid === undefined) return undefined;
  const rootTreeHex = rootOid.toString('hex');
  if (!options.amend) {
    const unchanged = compareTreeSha !== undefined ? rootTreeHex === compareTreeSha : entries.length === 0;
    if (unchanged && !options.allowEmpty) return undefined;
  }
  const ts = Math.floor(Date.now() / 1000);
  const msg = options.message.endsWith('\n') ? options.message : `${options.message}\n`;
  const parentLines = commitParents.map((p) => `parent ${p}\n`).join('');
  const commitBody = Buffer.from(
    `tree ${rootTreeHex}\n${parentLines}author ${options.authorName} <${options.authorEmail}> ${ts} +0000\ncommitter ${options.committerName} <${options.committerEmail}> ${ts} +0000\n\n${msg}`,
    'utf8',
  );
  const commitPayload = Buffer.concat([Buffer.from(`commit ${commitBody.length}\0`, 'latin1'), commitBody]);
  const commitSha = createHash(repoFmt).update(commitPayload).digest('hex');
  try {
    const { pending } = options;
    for (const payload of [...(pending?.payloads ?? []), ...payloads]) writeLooseSha1ObjectSync(dirs.commonDir, payload, repoFmt);
    if (pending !== undefined) writeGeneralDircV2Index(indexPath, pending.entries, repoFmt, pending.worktreeRoot);
    writeLooseSha1ObjectSync(dirs.commonDir, commitPayload, repoFmt);
    mkdirSync(dirname(targetRefFile), { recursive: true });
    writeFileSync(targetRefFile, `${commitSha}\n`);
    return commitSha;
  } finally {
    invalidateMutableSyncTurnGitState();
  }
}

function hashDiskItemSync(
  fullPath: string,
  repoFmt: 'sha1' | 'sha256',
  trackedMode?: number,
  existingStat?: Stats,
): { readonly mode: number; readonly payload: Buffer; readonly oid: Buffer } | undefined {
  const st = existingStat ?? lstatSync(fullPath, { throwIfNoEntry: false });
  if (st === undefined) return undefined;
  if (st.isSymbolicLink()) {
    let targetBuf: Buffer;
    try { targetBuf = readLinkTarget(fullPath); } catch { return undefined; }
    const payload = Buffer.concat([Buffer.from(`blob ${targetBuf.length}\0`, 'latin1'), targetBuf]);
    return { mode: 0o120000, payload, oid: createHash(repoFmt).update(payload).digest() };
  }
  if (process.platform === 'win32' && trackedMode === 0o120000) return undefined;
  if (st.isFile() && st.size <= 524_288) {
    let content: Buffer;
    try { content = readFileSync(fullPath); } catch { return undefined; }
    const payload = Buffer.concat([Buffer.from(`blob ${content.length}\0`, 'latin1'), content]);
    const mode = isDiskExecutable(st.mode, trackedMode) ? 0o100755 : 0o100644;
    return { mode, payload, oid: createHash(repoFmt).update(payload).digest() };
  }
  return undefined;
}

function tryCommitAllTrackedGeneralSync(
  worktreeRoot: string,
  dirs: LocalGitDirs,
  repoFmt: 'sha1' | 'sha256',
  options: {
    readonly message: string;
    readonly allowEmpty: boolean;
    readonly authorName: string;
    readonly authorEmail: string;
    readonly committerName: string;
    readonly committerEmail: string;
  },
): string | undefined {
  const indexPath = join(dirs.gitDir, 'index');
  let existing: GeneralIndexEntry[] | undefined;
  try { existing = parseGeneralDircV2Index(readFileSync(indexPath), repoFmt); } catch { return undefined; }
  if (existing === undefined || existing.some((e) => e.stage !== 0)) return undefined;
  if (userAttributesMayApply(worktreeRoot, dirs.commonDir, ambientEnv())) return undefined;
  if (needsWindowsAttributes(dirs, worktreeRoot, existing.map((e) => e.path), existing.map((e) => e.path))) return undefined;
  const nextEntries: GeneralIndexEntry[] = [];
  const payloads: Buffer[] = [];
  for (const item of existing) {
    if (item.mode === 0o160000) return undefined;
    const full = join(worktreeRoot, item.path);
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (st === undefined) continue;
    const hashed = hashDiskItemSync(full, repoFmt, item.mode, st);
    if (hashed === undefined) return undefined;
    payloads.push(hashed.payload);
    nextEntries.push({
      path: item.path,
      pathBuf: item.pathBuf,
      mode: hashed.mode,
      stage: 0,
      oid: hashed.oid,
    });
  }
  return tryCommitGeneralStagedIndexSync(dirs, repoFmt, {
    ...options, amend: false, pending: { entries: nextEntries, payloads, worktreeRoot },
  });
}

function canChangeEntries(directory: string): boolean {
  try {
    accessSync(directory, constants.W_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function canReplacePaths(
  worktreeRoot: string,
  oldPaths: Iterable<string>,
  nextPaths: { has(path: string): boolean; keys(): Iterable<string> },
): boolean {
  const dropped = new Set([...oldPaths].filter((path) => !nextPaths.has(path)));
  const directories = new Set<string>();
  const inspect = (path: string): Stats | undefined => lstatSync(join(worktreeRoot, path), { throwIfNoEntry: false });
  const droppedParents = new Set([...dropped].flatMap((path) => parentsOf(path)));
  const willBeEmptied = (dir: string): boolean => {
    if (!droppedParents.has(dir) || !canChangeEntries(join(worktreeRoot, dir))) return false;
    const entries = readdirSync(join(worktreeRoot, dir), { withFileTypes: true });
    return entries.length > 0 && entries.every((entry) => {
      const path = `${dir}/${entry.name}`;
      return entry.isDirectory() ? willBeEmptied(path) : dropped.has(path);
    });
  };
  const isSafe = (path: string): boolean => {
    for (const parent of parentsOf(path)) {
      if (directories.has(parent)) continue;
      const st = inspect(parent);
      if (st === undefined) return true;
      if (!st.isDirectory()) return st.isFile() && dropped.has(parent) && !dropped.has(path);
      directories.add(parent);
    }
    if (dropped.has(path)) return true;
    const st = inspect(path);
    return st === undefined || st.isFile()
      || (st.isDirectory() && canChangeEntries(join(worktreeRoot, dirname(path))) && willBeEmptied(path));
  };
  return [...dropped, ...nextPaths.keys()].every((path) => isSafe(path));
}

function canUpdateLooseFiles(
  worktreeRoot: string,
  objectsDirs: readonly string[],
  oldPaths: Iterable<string>,
  files: ReadonlyMap<string, DiskFileEntry>,
  pending: ReadonlyMap<string, Buffer> = new Map(),
): boolean {
  if (!canReplacePaths(worktreeRoot, oldPaths, files)) return false;
  for (const [relPath, entry] of files) {
    const st = process.platform === 'win32' ? undefined : lstatSync(join(worktreeRoot, relPath), { throwIfNoEntry: false });
    if (st?.isFile() && ((st.mode & 0o100) !== 0) !== (entry.mode === 0o100755)) return false;
    const hex = entry.oid.toString('hex');
    if (readLooseBlobBytesInDirs(objectsDirs, hex, 262_144) !== undefined) continue;
    if (!pending.has(hex) || objectsDirs.some((dir) => existsSync(join(dir, hex.slice(0, 2), hex.slice(2))))) return false;
  }
  return true;
}

function removeEmptyParentsSync(worktreeRoot: string, relPath: string): void {
  let parentRel = dirname(relPath);
  while (parentRel !== '.' && parentRel !== '') {
    const absParent = join(worktreeRoot, parentRel);
    if (lstatSync(absParent).isSymbolicLink()) return;
    try {
      rmdirSync(absParent);
    } catch (error) {
      if (/^(?:EACCES|EBUSY|EEXIST|ENOTEMPTY|EPERM)$/.test((error as NodeJS.ErrnoException | undefined)?.code ?? '')) return;
      throw error;
    }
    parentRel = dirname(parentRel);
  }
}

function removeDroppedFilesSync(
  worktreeRoot: string,
  currentFiles: ReadonlyMap<string, DiskFileEntry>,
  nextFiles: ReadonlyMap<string, DiskFileEntry>,
): void {
  for (const oldPath of currentFiles.keys()) {
    if (nextFiles.has(oldPath)) continue;
    const fullOld = join(worktreeRoot, oldPath);
    if (lstatSync(fullOld, { throwIfNoEntry: false }) === undefined) continue;
    unlinkSync(fullOld);
    removeEmptyParentsSync(worktreeRoot, oldPath);
  }
}

function writeLooseTreeFilesAndIndexSync(
  worktreeRoot: string,
  objectsDirs: readonly string[],
  files: ReadonlyMap<string, DiskFileEntry>,
  indexPath: string,
  repoFmt: 'sha1' | 'sha256',
): boolean {
  const nextIdx: GeneralIndexEntry[] = [];
  for (const [relPath, entry] of files) {
    const fullPath = join(worktreeRoot, relPath);
    mkdirSync(dirname(fullPath), { recursive: true });
    const bytes = readLooseBlobBytesInDirs(objectsDirs, entry.oid.toString('hex'), 262_144);
    if (bytes === undefined) return false;
    writeFileSync(fullPath, bytes, { mode: entry.mode === 0o100755 ? 0o755 : 0o644 });
    nextIdx.push({ path: relPath, pathBuf: Buffer.from(relPath, 'utf8'), mode: entry.mode, stage: 0, oid: entry.oid });
  }
  return writeGeneralDircV2Index(indexPath, nextIdx, repoFmt, worktreeRoot);
}

function flattenLooseGeneralTreeSync(
  objectsDirs: readonly string[],
  treeOid: string,
  _repoFmt: 'sha1' | 'sha256',
  pending?: ReadonlyMap<string, Buffer>,
): Map<string, DiskFileEntry> | undefined {
  const out = new Map<string, DiskFileEntry>();
  let visited = 0;
  const walk = (oid: string, prefix: string): boolean => {
    visited += 1;
    if (visited > 128 || out.size > 128) return false;
    const pendingTree = pending?.get(oid);
    if (pendingTree !== undefined && pendingTree.length > 262_144 && deflateSync(pendingTree).length > 262_144) return false;
    const map = parseLooseTreeMapInDirs(objectsDirs, oid, true, true, pendingTree);
    if (map === undefined) return false;
    for (const [name, entry] of map) {
      if (isUnsafeWindowsEntry(name) || (process.platform === 'win32' && name === '.gitattributes')) return false;
      const full = prefix === '' ? name : `${prefix}/${name}`;
      if (entry.mode === '040000') {
        if (!walk(entry.oid, full)) return false;
      } else {
        const numMode = entry.mode === '100755'
          ? 0o100755
          : entry.mode === '120000'
            ? 0o120000
            : entry.mode === '160000'
              ? 0o160000
              : 0o100644;
        out.set(full, { mode: numMode, oid: Buffer.from(entry.oid, 'hex') });
      }
    }
    return true;
  };
  return walk(treeOid, '') ? out : undefined;
}

function trySwitchCleanLooseTreeGeneralSync(
  canonicalCwd: string,
  dirs: LocalGitDirs,
  currentHeadSha: string,
  detach: boolean,
  targetArg: string | undefined,
  repoFmt: 'sha1' | 'sha256',
): string | undefined {
  const oidHexLen = repoFmt === 'sha256' ? 64 : 40;
  const objectsDirs = resolveObjectsDirs(dirs.commonDir);
  if (objectsDirs === undefined) return undefined;
  const currentTreeSha = readLooseCommitTreeInDirs(objectsDirs, currentHeadSha);
  if (currentTreeSha === undefined) return undefined;
  const currentFlat = flattenLooseGeneralTreeSync(objectsDirs, currentTreeSha, repoFmt);
  if (currentFlat === undefined || [...currentFlat.values()].some((e) => e.mode !== 0o100644 && e.mode !== 0o100755)) {
    return undefined;
  }
  const indexPath = join(dirs.gitDir, 'index');
  if (statSync(indexPath, { throwIfNoEntry: false })?.isFile()) {
    let idx: GeneralIndexEntry[] | undefined;
    try { idx = parseGeneralDircV2Index(readFileSync(indexPath), repoFmt); } catch { return undefined; }
    if (idx === undefined || idx.length !== currentFlat.size) return undefined;
    for (const item of idx) {
      const exp = currentFlat.get(item.path);
      if (exp === undefined || item.stage !== 0 || item.mode !== exp.mode || !item.oid.equals(exp.oid)) return undefined;
    }
  } else if (currentFlat.size > 0) {
    return undefined;
  }
  let diskCount = 0;
  const verifyClean = (dirPath: string, prefix: string, isRoot: boolean): boolean => {
    let names: string[];
    try { names = readdirSync(dirPath); } catch { return false; }
    for (const name of names) {
      if (isRoot && name === '.git') continue;
      if (name === '.git') return false;
      const full = join(dirPath, name);
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (st === undefined || st.isSymbolicLink()) return false;
      const rel = prefix === '' ? name : `${prefix}/${name}`;
      if (st.isDirectory()) {
        if (!verifyClean(full, rel, false)) return false;
      } else if (st.isFile()) {
        const exp = currentFlat.get(rel);
        if (exp === undefined) return false;
        diskCount += 1;
        const hashed = hashDiskItemSync(full, repoFmt, exp.mode);
        if (hashed === undefined || hashed.mode !== exp.mode || !hashed.oid.equals(exp.oid)) return false;
      } else {
        return false;
      }
    }
    return true;
  };
  if (!verifyClean(canonicalCwd, '', true) || diskCount !== currentFlat.size) return undefined;

  let nextHeadContent: string;
  let targetSha: string | undefined;
  if (detach) {
    targetSha = tryResolveLooseCommitSync(canonicalCwd, targetArg ?? 'HEAD');
    if (targetSha === undefined) return undefined;
    nextHeadContent = `${targetSha}\n`;
  } else {
    if (targetArg === undefined || !isSimpleValidBranchName(targetArg)) return undefined;
    const branchFile = join(dirs.commonDir, 'refs', 'heads', targetArg);
    if (!statSync(branchFile, { throwIfNoEntry: false })?.isFile()) return undefined;
    try {
      const raw = readFileSync(branchFile, 'utf8').replace(/\r?\n$/, '');
      if (raw.length !== oidHexLen || !/^[0-9a-f]+$/.test(raw)) return undefined;
      targetSha = raw;
    } catch {
      return undefined;
    }
    nextHeadContent = `ref: refs/heads/${targetArg}\n`;
  }
  const targetTree = readLooseCommitTreeInDirs(objectsDirs, targetSha);
  if (targetTree === undefined) return undefined;
  if (targetTree === currentTreeSha) {
    try { writeFileSync(join(dirs.gitDir, 'HEAD'), nextHeadContent); return ''; } catch { return undefined; }
  }
  const targetFlat = flattenLooseGeneralTreeSync(objectsDirs, targetTree, repoFmt);
  if (userAttributesMayApply(canonicalCwd, dirs.commonDir) || needsWindowsAttributes(dirs, canonicalCwd, [])) return undefined;
  if (targetFlat === undefined || [...targetFlat.values()].some((e) => e.mode !== 0o100644 && e.mode !== 0o100755)) {
    return undefined;
  }
  try {
    if (!canUpdateLooseFiles(canonicalCwd, objectsDirs, currentFlat.keys(), targetFlat)) return undefined;
    removeDroppedFilesSync(canonicalCwd, currentFlat, targetFlat);
    if (!writeLooseTreeFilesAndIndexSync(canonicalCwd, objectsDirs, targetFlat, indexPath, repoFmt)) return undefined;
    writeFileSync(join(dirs.gitDir, 'HEAD'), nextHeadContent);
    return '';
  } catch {
    return undefined;
  }
}

function tryWriteExtendedSnapshotTreeAndIndexSync(
  worktreeRoot: string,
  dirs: LocalGitDirs,
  localCfg: string,
  rawIndex: Buffer | null,
  indexOutPath: string | undefined,
  freshConfig: string | undefined,
): string | undefined {
  if (!isSystemGitActive()) return undefined;
  if (userAttributesMayApply(worktreeRoot, dirs.commonDir, ambientEnv())) return undefined;
  let excludesRuledOut = false;
  const existing = rawIndex === null ? [] : parseGeneralDircV2Index(rawIndex, 'sha1');
  if (existing === undefined || existing.some((e) => e.stage !== 0 || e.mode === 0o160000)) return undefined;
  const precompose = process.platform === 'darwin' && !/^\s*precomposeunicode\s*=\s*false\s*$/im.test(localCfg);
  const payloads: Buffer[] = [];
  const entriesByPath = new Map<string, GeneralIndexEntry>();

  for (const item of existing) {
    const full = join(worktreeRoot, item.path);
    const hashed = hashDiskItemSync(full, 'sha1', item.mode);
    if (hashed === undefined) continue;
    payloads.push(hashed.payload);
    entriesByPath.set(item.path, {
      path: item.path,
      pathBuf: item.pathBuf,
      mode: hashed.mode,
      stage: 0,
      oid: hashed.oid,
    });
  }

  let filesSeen = 0;
  let aborted = false;
  const walkDisk = (dirPath: string, prefix: string, isRoot: boolean): void => {
    if (aborted) return;
    let entries;
    try { entries = readdirSync(dirPath, { withFileTypes: true }); } catch { aborted = true; return; }
    for (const entry of entries) {
      const rawName = entry.name;
      if (isRoot && rawName === '.git') continue;
      if (rawName === '.git' || rawName === '.gitignore' || rawName === '.gitattributes' || rawName.includes('\0')) {
        aborted = true;
        return;
      }
      const full = join(dirPath, rawName);
      const gitName = precompose ? rawName.normalize('NFC') : rawName;
      const relPath = prefix === '' ? gitName : `${prefix}/${gitName}`;
      if (entry.isDirectory()) {
        walkDisk(full, relPath, false);
        if (aborted) return;
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        filesSeen += 1;
        if (filesSeen > 64) { aborted = true; return; }
        if (entriesByPath.has(relPath)) continue;
        excludesRuledOut ||= !localExcludesMayApply(dirs, freshConfig);
        if (!excludesRuledOut) { aborted = true; return; }
        const hashed = hashDiskItemSync(full, 'sha1', existing.find((item) => item.path === relPath)?.mode);
        if (hashed === undefined) { aborted = true; return; }
        payloads.push(hashed.payload);
        entriesByPath.set(relPath, {
          path: relPath,
          pathBuf: Buffer.from(relPath, 'utf8'),
          mode: hashed.mode,
          stage: 0,
          oid: hashed.oid,
        });
      } else {
        aborted = true;
        return;
      }
    }
  };
  walkDisk(worktreeRoot, '', true);
  if (aborted) return undefined;

  const finalEntries = [...entriesByPath.values()];
  const rootOid = buildGeneralTreePayloadsSync(finalEntries, 'sha1', payloads);
  if (rootOid === undefined) return undefined;
  try {
    for (const payload of payloads) writeLooseSha1ObjectSync(dirs.commonDir, payload, 'sha1');
    if (indexOutPath !== undefined) {
      if (!writeGeneralDircV2Index(indexOutPath, finalEntries, 'sha1', worktreeRoot)) return undefined;
    }
    return rootOid.toString('hex');
  } finally {
    invalidateMutableSyncTurnGitState();
  }
}

function isUnsupportedIgnoreRule(line: string): boolean {
  return /[!*?[\]\\]|^\/\/$/.test(line) || (line.endsWith('/') && line.slice(1, -1).includes('/'));
}

type RootIgnoreMatcher = (relPath: string, isDir: boolean, exactCase?: boolean) => boolean;

function isExplicitlyCaseSensitive(localCfg: string): boolean {
  return !/worktreeConfig/i.test(localCfg)
    && localCfg.match(/ignorecase/gi)?.length === 1
    && /^\s*\[core\][^[]*^\s*ignorecase\s*=\s*false\s*$/im.test(localCfg);
}

function parseLiteralIgnoreText(text: string, caseSensitive: boolean): RootIgnoreMatcher | undefined {
  const lines = text.split(/\r?\n/).filter((line) => !line.startsWith('#')).map((line) => line.replace(/ +$/, ''));
  if (lines.some((line) => line !== line.trim() || isUnsupportedIgnoreRule(line))) return undefined;
  const exactRules = new Set(lines);
  const foldedRules = new Set(lines.map((line) => line.toLowerCase()));
  return (relPath: string, isDir: boolean, exactCase = caseSensitive): boolean => {
    const rules = exactCase ? exactRules : foldedRules;
    const parts = (exactCase ? relPath : relPath.toLowerCase()).split('/');
    return parts.some((name, i) => {
      const path = parts.slice(0, i + 1).join('/');
      const isDirectory = isDir || i < parts.length - 1;
      return [name, path, `/${path}`].some((rule) => rules.has(rule) || (isDirectory && rules.has(`${rule}/`)));
    });
  };
}

function readRootIgnoreText(worktreeRoot: string): string | undefined {
  const ignorePath = join(worktreeRoot, '.gitignore');
  const st = lstatSync(ignorePath, { throwIfNoEntry: false });
  if (st === undefined) return '';
  if (!st.isFile()) return undefined;
  try { return readFileSync(ignorePath, 'utf8'); } catch { return undefined; }
}

function tryComputeSimpleFilteredDirtyScopeSync(
  worktreeRoot: string,
  baseRef: string,
  baseSha: string,
  baseTree: string,
): ChangedScope | undefined {
  if (!isSystemGitActive() || hasGitEnvOverride()) return undefined;
  const dirs = resolveLocalGitDirsSync(worktreeRoot);
  if (dirs === undefined) return undefined;
  const env = ambientEnv();
  const safety = inspectWorktreeConfigSafetySync(dirs, env, false, true);
  if (!safety.safeForCleanCheck || safety.hasGlobalIgnore) return undefined;
  if (env.GIT_CONFIG_GLOBAL !== '/dev/null' && !safety.safeForUntrackedList) return undefined;
  if (hasReplaceRefsSync(dirs.commonDir)) return undefined;
  let canonicalRoot: string;
  try { canonicalRoot = realpathSync(worktreeRoot); } catch { return undefined; }
  const isRoot = dirs.gitDir === dirs.commonDir
    ? basename(dirs.commonDir) === '.git' && dirname(dirs.commonDir) === canonicalRoot
    : lstatSync(join(canonicalRoot, '.git'), { throwIfNoEntry: false })?.isFile() === true;
  if (!isRoot) return undefined;
  let localCfg = '';
  try { localCfg = readFileSync(join(dirs.commonDir, 'config'), 'utf8'); } catch { return undefined; }
  if (/\[filter\b|^\s*(?:eol|attributesfile|filemode\s*=\s*false)\s*=/im.test(localCfg)) return undefined;
  let autocrlf = false;
  const acMatch = /^\s*autocrlf\s*=\s*(\S+)\s*$/im.exec(localCfg);
  if (acMatch?.[1] !== undefined) {
    const v = acMatch[1].toLowerCase();
    if (v === 'true') autocrlf = true;
    else if (v !== 'false') return undefined;
  }
  let tsBinary = false;
  if (statSync(join(canonicalRoot, '.gitattributes'), { throwIfNoEntry: false }) !== undefined) {
    let raw = '';
    try { raw = readFileSync(join(canonicalRoot, '.gitattributes'), 'utf8'); } catch { return undefined; }
    if (raw.trim() !== '*.ts binary') return undefined;
    tsBinary = true;
  }
  let tsTextEolCrlf = false;
  const infoAttr = join(dirs.commonDir, 'info', 'attributes');
  if (statSync(infoAttr, { throwIfNoEntry: false }) !== undefined) {
    let raw = '';
    try { raw = readFileSync(infoAttr, 'utf8'); } catch { return undefined; }
    if (raw.trim() !== '*.ts text eol=crlf') return undefined;
    tsTextEolCrlf = true;
  }
  const hasRootIgnore = statSync(join(canonicalRoot, '.gitignore'), { throwIfNoEntry: false }) !== undefined;
  const rootIgnoreText = readRootIgnoreText(canonicalRoot);
  if (rootIgnoreText === undefined) return undefined;
  let excludeText = '';
  try { excludeText = readFileSync(join(dirs.commonDir, 'info', 'exclude'), 'utf8'); } catch {}
  const hasExcludeRules = !excludeText.split(/\r?\n/).every((line) => line.trim() === '' || line.startsWith('#'));
  const ignoreMatcher = parseLiteralIgnoreText(`${rootIgnoreText}\n${excludeText}`, isExplicitlyCaseSensitive(localCfg));
  if (ignoreMatcher === undefined) return undefined;
  if (!autocrlf && !tsBinary && !tsTextEolCrlf && !hasRootIgnore && !hasExcludeRules) return undefined;
  const repoFmt = detectRepoObjectFormatSync(dirs.commonDir);
  if (repoFmt !== 'sha1') return undefined;
  const indexPath = env.GIT_INDEX_FILE !== undefined ? resolve(worktreeRoot, env.GIT_INDEX_FILE) : join(dirs.gitDir, 'index');
  const cachedPaths = new Set<string>();
  const cachedModes = new Map<string, number>();
  if (statSync(indexPath, { throwIfNoEntry: false })?.isFile()) {
    let parsedIdx: GeneralIndexEntry[] | undefined;
    try { parsedIdx = parseGeneralDircV2Index(readFileSync(indexPath), 'sha1'); } catch { return undefined; }
    if (parsedIdx === undefined || parsedIdx.some((e) => e.stage !== 0)) return undefined;
    for (const e of parsedIdx) cachedPaths.add(e.path);
    for (const e of parsedIdx) cachedModes.set(e.path, e.mode);
  }
  const objectsDirs = resolveObjectsDirs(dirs.commonDir);
  if (objectsDirs === undefined) return undefined;
  const baseFiles = flattenLooseRegularTreeInDirs(objectsDirs, baseTree);
  if (baseFiles === undefined) return undefined;
  const diskFiles = new Map<string, { readonly mode: number; readonly bytes: Buffer }>();
  const rejectsUntracked = once(() => localExcludesMayApply(dirs, localCfg));
  let filesSeen = 0;
  let aborted = false;
  const isIgnored = (rel: string, isDir: boolean): boolean => {
    if (!ignoreMatcher(rel, isDir)) return false;
    if (!ignoreMatcher(rel, isDir, true)) aborted = true;
    return true;
  };
  const walk = (dirPath: string, prefix: string, atRoot: boolean): void => {
    if (aborted) return;
    let entries;
    try { entries = readdirSync(dirPath, { withFileTypes: true }); } catch { aborted = true; return; }
    for (const entry of entries) {
      if (atRoot && entry.name === '.git') continue;
      if (entry.name === '.git' || (!atRoot && (entry.name === '.gitignore' || entry.name === '.gitattributes'))) {
        aborted = true;
        return;
      }
      if (entry.name.includes('\0') || entry.name !== entry.name.normalize('NFC') || entry.isSymbolicLink()) {
        aborted = true;
        return;
      }
      const full = join(dirPath, entry.name);
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        const hasTrackedInside = [...cachedPaths].some((p) => p.startsWith(`${rel}/`));
        if (!hasTrackedInside && isIgnored(rel, true)) continue;
        walk(full, rel, false);
        if (aborted) return;
      } else if (entry.isFile()) {
        filesSeen += 1;
        if (filesSeen > 64) { aborted = true; return; }
        let st;
        let bytes: Buffer;
        try {
          st = lstatSync(full);
          if (!st.isFile() || st.size > 16_384) { aborted = true; return; }
          if (!cachedPaths.has(rel)) {
            if (isIgnored(rel, false)) continue;
            if (rejectsUntracked()) { aborted = true; return; }
          }
          bytes = readFileSync(full);
        } catch {
          aborted = true;
          return;
        }
        diskFiles.set(rel, { mode: isDiskExecutable(st.mode, cachedModes.get(rel)) ? 0o100755 : 0o100644, bytes });
      } else {
        aborted = true;
        return;
      }
    }
  };
  walk(canonicalRoot, '', true);
  if (aborted) return undefined;
  const allPaths = [...new Set([...baseFiles.keys(), ...diskFiles.keys()])].sort();
  const changedFiles: string[] = [];
  const changedLines = new Map<string, LineRange[]>();
  for (const relPath of allPaths) {
    const baseEntry = baseFiles.get(relPath);
    const diskEntry = diskFiles.get(relPath);
    if (diskEntry === undefined) {
      changedFiles.push(relPath);
      continue;
    }
    const isBinary = tsBinary && relPath.endsWith('.ts');
    const cleanCrlf = !isBinary && (autocrlf || (tsTextEolCrlf && relPath.endsWith('.ts')));
    if (!cachedPaths.has(relPath) || baseEntry === undefined) {
      changedFiles.push(relPath);
      const bytes = diskEntry.bytes;
      if (bytes.length === 0 || bytes.includes(0)) continue;
      const lines = bytes.toString('utf8').split('\n');
      const count = lines.length - (lines.at(-1) === '' ? 1 : 0);
      if (count > 0) changedLines.set(relPath, [{ start: 1, end: count }]);
      continue;
    }
    const oldBytes = readLooseBlobBytesInDirs(objectsDirs, baseEntry.oid.toString('hex'));
    if (oldBytes === undefined || oldBytes.length > 16_384 || oldBytes.includes(0) || diskEntry.bytes.includes(0)) {
      return undefined;
    }
    const normNewBytes = cleanCrlf && !oldBytes.includes(0x0d)
      ? Buffer.from(diskEntry.bytes.toString('latin1').replaceAll('\r\n', '\n'), 'latin1')
      : diskEntry.bytes;
    if (baseEntry.mode === diskEntry.mode && oldBytes.equals(normNewBytes)) continue;
    changedFiles.push(relPath);
    if (isBinary) continue;
    const oldLines = splitLatin1Lines(oldBytes);
    const newLines = splitLatin1Lines(normNewBytes);
    const hunks = computeUniqueAnchorDiffHunks(oldLines, newLines) ?? computeSmallExactDiffHunks(oldLines, newLines);
    if (hunks === undefined) return undefined;
    const ranges: LineRange[] = [];
    for (const h of hunks) {
      if (h.newCount > 0) ranges.push({ start: h.newIndex + 1, end: h.newIndex + h.newCount });
    }
    if (ranges.length > 0) changedLines.set(relPath, ranges);
  }
  return { baseRef, baseSha, changedFiles, changedLines };
}

type DecomposedNameMode = 'literal' | 'composed' | 'ambiguous';

const nonAscii = /[^\0-\x7f]/;
const composableName = /^[\x20-\x7e\u00a0-\u024f\u1e00-\u1eff\u3005\u3041-\u3096\u30a1-\u30fe\u4e00-\u9fff]+$/;

function readDecomposedNameMode(localCfg: string): DecomposedNameMode {
  if (process.platform !== 'darwin') return 'literal';
  if (/worktreeConfig|\\$/im.test(localCfg)) return 'ambiguous';
  let inCore = false;
  let mode: DecomposedNameMode = 'ambiguous';
  for (const line of localCfg.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) inCore = /^\s*\[core\]\s*$/i.test(line);
    if (!/precomposeunicode/i.test(line)) continue;
    const value = /^\s*precomposeunicode\s*=\s*(true|false)\s*$/i.exec(line)?.[1];
    if (!inCore || value === undefined) return 'ambiguous';
    mode = value.toLowerCase() === 'true' ? 'composed' : 'literal';
  }
  return mode;
}

function spellDecomposedName(name: string, mode: DecomposedNameMode): string | undefined {
  if (mode !== 'composed') return mode === 'literal' ? name : undefined;
  const composed = name.normalize('NFC');
  return composed.normalize('NFD') === name && composableName.test(composed) ? composed : undefined;
}

function tryListCachedAndOthersFallbackSync(worktreeRoot: string, untrackedOnly = false): readonly string[] | undefined {
  if (!isSystemGitActive() || hasGitEnvOverride()) return undefined;
  const dirs = resolveLocalGitDirsSync(worktreeRoot);
  if (dirs === undefined) return undefined;
  const freshConfig = trackConfigRead(dirs.commonDir);
  const repoFmt = detectRepoObjectFormatSync(dirs.commonDir);
  if (repoFmt === undefined) return undefined;
  const safety = inspectWorktreeConfigSafetySync(dirs, ambientEnv(), false, true);
  if (!safety.safeForCleanCheck || !safety.safeForUntrackedList) return undefined;
  let canonicalRoot: string;
  try { canonicalRoot = realpathSync(worktreeRoot); } catch { return undefined; }
  const isRoot = dirs.gitDir === dirs.commonDir
    ? basename(dirs.commonDir) === '.git' && dirname(dirs.commonDir) === canonicalRoot
    : lstatSync(join(canonicalRoot, '.git'), { throwIfNoEntry: false })?.isFile() === true;
  if (!isRoot) return undefined;

  const localCfg = getSyncTurnCommonDirState(dirs.commonDir).rawConfig;
  const ignoreText = readRootIgnoreText(canonicalRoot);
  if (ignoreText === undefined) return undefined;
  const ignoreMatcher = parseLiteralIgnoreText(ignoreText, isExplicitlyCaseSensitive(localCfg));
  if (ignoreMatcher === undefined) return undefined;

  const indexPath = join(dirs.gitDir, 'index');
  const cachedPaths = new Set<string>();
  const gitlinkPaths = new Set<string>();
  if (statSync(indexPath, { throwIfNoEntry: false })?.isFile()) {
    let entries: GeneralIndexEntry[] | undefined;
    try { entries = parseGeneralDircV2Index(readFileSync(indexPath), repoFmt); } catch { return undefined; }
    if (entries === undefined || entries.some((e) => e.stage !== 0)) return undefined;
    for (const e of entries) {
      cachedPaths.add(e.path);
      if (e.mode === 0o160000) gitlinkPaths.add(e.path);
    }
  }

  let nameMode: DecomposedNameMode | undefined;
  const out = untrackedOnly ? new Set<string>() : new Set<string>(cachedPaths);
  let visited = 0;
  let aborted = false;
  const isIgnored = (rel: string, isDir: boolean): boolean => {
    if (!ignoreMatcher(rel, isDir)) return false;
    if (!ignoreMatcher(rel, isDir, true)) aborted = true;
    return true;
  };
  const walk = (dirPath: string, prefix: string, atRoot: boolean): void => {
    if (aborted) return;
    let names: string[];
    try { names = readdirSync(dirPath); } catch { aborted = true; return; }
    for (const name of names) {
      if (atRoot && name === '.git') continue;
      if (name === '.git') { aborted = true; return; }
      if (!atRoot && (name === '.gitignore' || name === '.gitattributes')) { aborted = true; return; }
      let gitName = name;
      if (name !== name.normalize('NFC')) {
        nameMode ??= !nonAscii.test(ignoreText) && ![...cachedPaths].some((path) => nonAscii.test(path))
          ? readDecomposedNameMode(localCfg)
          : 'ambiguous';
        const spelled = spellDecomposedName(name, nameMode);
        if (spelled === undefined || (spelled !== name && names.includes(spelled))) { aborted = true; return; }
        gitName = spelled;
      }
      const full = join(dirPath, name);
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (st === undefined) { aborted = true; return; }
      const rel = prefix === '' ? gitName : `${prefix}/${gitName}`;
      visited += 1;
      if (visited > 256) { aborted = true; return; }
      if (st.isSymbolicLink()) {
        if (!cachedPaths.has(rel) && !isIgnored(rel, false)) out.add(rel);
      } else if (st.isDirectory()) {
        if (gitlinkPaths.has(rel)) continue;
        if (lstatSync(join(full, '.git'), { throwIfNoEntry: false }) !== undefined) {
          if (!cachedPaths.has(rel) && !isIgnored(rel, true)) out.add(`${rel}/`);
          continue;
        }
        const hasTrackedInside = [...cachedPaths].some((p) => p.startsWith(`${rel}/`));
        if (!hasTrackedInside && isIgnored(rel, true)) continue;
        walk(full, rel, false);
        if (aborted) return;
      } else if (st.isFile()) {
        if (!cachedPaths.has(rel) && !isIgnored(rel, false)) out.add(rel);
      } else {
        aborted = true;
        return;
      }
    }
  };
  walk(canonicalRoot, '', true);
  if (aborted) return undefined;
  const hasUntracked = out.size > (untrackedOnly ? 0 : cachedPaths.size);
  if (hasUntracked && localExcludesMayApply(dirs, freshConfig())) return undefined;
  return [...out].sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
}

function tryStatusPorcelainV2AllSync(worktreeRoot: string): string | undefined {
  if (!isSystemGitActive() || hasGitEnvOverride()) return undefined;
  const env = ambientEnv();
  if (env.GIT_INDEX_FILE) return undefined;
  const dirs = resolveLocalGitDirsSync(worktreeRoot);
  if (dirs === undefined) return undefined;
  const freshConfig = trackConfigRead(dirs.commonDir);
  const commonState = getSyncTurnCommonDirState(dirs.commonDir);
  const repoFmt = commonState.objectFormat;
  if (repoFmt === undefined) return undefined;
  const oidHexLen = repoFmt === 'sha256' ? 64 : 40;
  const zeroOid = '0'.repeat(oidHexLen);

  const localCfg = commonState.rawConfig;
  if (
    localCfg === '' || !/^\s*bare\s*=\s*false\s*$/im.test(localCfg)
    || unsafeCommitCfg.test(localCfg)
  ) {
    return undefined;
  }
  if (commonState.hasReplaceRefs) return undefined;
  if (!commonState.excludeIsBlank) return undefined;
  const checkSparse = !(env.GIT_CONFIG_GLOBAL === '/dev/null' && env.GIT_CONFIG_NOSYSTEM === '1' && !/sparsecheckout/i.test(localCfg));
  if (
    checkSparse
    && (dirs.gitDir !== dirs.commonDir || commonState.hasInfoDir)
    && statSync(join(dirs.gitDir, 'info', 'sparse-checkout'), { throwIfNoEntry: false }) !== undefined
  ) return undefined;

  const objectsDirs = resolveObjectsDirs(dirs.commonDir);
  if (objectsDirs === undefined) return undefined;

  let headRaw: string;
  try { headRaw = readFileSync(join(dirs.gitDir, 'HEAD'), 'utf8').replace(/\r?\n$/, ''); } catch { return undefined; }
  let branchHeader: string;
  let headSha: string | null = null;
  if (headRaw.startsWith('ref: ')) {
    const sym = headRaw.slice('ref: '.length);
    if (!sym.startsWith('refs/heads/')) return undefined;
    branchHeader = sym.slice('refs/heads/'.length);
    const cachedSym = syncTurnResolvedRefCache.get(`${dirs.gitDir}\x000\x00${sym}`);
    if (typeof cachedSym === 'string') {
      headSha = cachedSym;
    } else {
      const refFile = join(dirs.commonDir, sym);
      try {
        const sha = readFileSync(refFile, 'utf8').replace(/\r?\n$/, '');
        if (sha.length !== oidHexLen || !/^[0-9a-f]+$/.test(sha)) return undefined;
        headSha = sha;
      } catch (error) {
        if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') return undefined;
        if (hasPackedRefsTurnSync(dirs.commonDir)) return undefined;
      }
    }
  } else if (headRaw.length === oidHexLen && /^[0-9a-f]+$/.test(headRaw)) {
    branchHeader = '(detached)';
    headSha = headRaw;
  } else {
    return undefined;
  }

  let headFiles = new Map<string, DiskFileEntry>();
  if (headSha !== null) {
    const headTree = readLooseCommitTreeInDirs(objectsDirs, headSha);
    if (headTree === undefined) return undefined;
    syncTurnResolvedRefCache.set(`${dirs.gitDir}\x000\x00HEAD`, headSha);
    if (headRaw.startsWith('ref: ')) {
      syncTurnResolvedRefCache.set(`${dirs.gitDir}\x000\x00${headRaw.slice('ref: '.length)}`, headSha);
    }
    const flat = flattenLooseGeneralTreeSync(objectsDirs, headTree, repoFmt);
    if (flat === undefined) return undefined;
    headFiles = flat;
  }

  const indexPath = join(dirs.gitDir, 'index');
  let rawEntries: GeneralIndexEntry[] = [];
  try {
    const parsed = parseGeneralDircV2Index(readFileSync(indexPath), repoFmt);
    if (parsed === undefined) return undefined;
    rawEntries = parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') return undefined;
  }

  if (needsWindowsAttributes(dirs, worktreeRoot, [], rawEntries.map((e) => e.path))) return undefined;
  const stageZero = new Map<string, GeneralIndexEntry>();
  const conflictStages = new Map<string, Map<1 | 2 | 3, GeneralIndexEntry>>();
  for (const e of rawEntries) {
    if (e.stage === 0) {
      stageZero.set(e.path, e);
    } else {
      let group = conflictStages.get(e.path);
      if (group === undefined) {
        group = new Map();
        conflictStages.set(e.path, group);
      }
      group.set(e.stage, e);
    }
  }

  const diskFiles = new Map<string, DiskFileEntry>();
  const rejectsUntracked = once(() => inspectUserIgnoreSync(env) !== 'absent' || localExcludesMayApply(dirs, freshConfig()));
  let visited = 0;
  let aborted = false;
  const walkDisk = (dirPath: string, prefix: string, isRoot: boolean): void => {
    if (aborted) return;
    let names: string[];
    try { names = readdirSync(dirPath); } catch { aborted = true; return; }
    for (const name of names) {
      if (isRoot && name === '.git') continue;
      if (name === '.git' || name === '.gitignore' || name === '.gitattributes') { aborted = true; return; }
      const full = join(dirPath, name);
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (st === undefined) { aborted = true; return; }
      const rel = prefix === '' ? name : `${prefix}/${name}`;
      visited += 1;
      if (visited > 128) { aborted = true; return; }
      if (st.isDirectory()) {
        if (stageZero.get(rel)?.mode === 0o160000) {
          try {
            if (readdirSync(full).length > 0) { aborted = true; return; }
          } catch {
            aborted = true;
            return;
          }
          continue;
        }
        walkDisk(full, rel, false);
        if (aborted) return;
      } else if (st.isFile() || st.isSymbolicLink()) {
        if (!stageZero.has(rel) && !conflictStages.has(rel) && rejectsUntracked()) { aborted = true; return; }
        const hashed = hashDiskItemSync(full, repoFmt, (stageZero.get(rel) ?? conflictStages.get(rel)?.get(2))?.mode, st);
        if (hashed === undefined) { aborted = true; return; }
        diskFiles.set(rel, { mode: hashed.mode, oid: hashed.oid });
      } else if (st.isSocket()) {
        continue;
      } else {
        aborted = true;
        return;
      }
    }
  };
  let canonicalRoot: string;
  const cachedRoot = syncTurnWorktreeRootCache.get(worktreeRoot);
  if (typeof cachedRoot === 'string') {
    canonicalRoot = cachedRoot;
  } else {
    try { canonicalRoot = realpathSync(worktreeRoot); } catch { return undefined; }
  }
  walkDisk(canonicalRoot, '', true);
  if (aborted) return undefined;

  const fmtMode = (m: number | undefined): string => {
    if (m === undefined) return '000000';
    if (m === 0o100755) return '100755';
    if (m === 0o120000) return '120000';
    if (m === 0o160000) return '160000';
    return '100644';
  };
  const sameItem = (
    a: DiskFileEntry | undefined,
    b: DiskFileEntry | undefined,
  ): boolean => a !== undefined && b !== undefined && a.mode === b.mode && a.oid.equals(b.oid);

  const allPaths = [...new Set([...headFiles.keys(), ...stageZero.keys(), ...conflictStages.keys(), ...diskFiles.keys()])]
    .sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));

  const trackedRecords: string[] = [];
  const untrackedRecords: string[] = [];

  for (const relPath of allPaths) {
    const conflict = conflictStages.get(relPath);
    if (conflict !== undefined) {
      const s1 = conflict.get(1);
      const s2 = conflict.get(2);
      const s3 = conflict.get(3);
      if (s1 === undefined || s2 === undefined || s3 === undefined) return undefined;
      const d = diskFiles.get(relPath);
      trackedRecords.push(
        `u UU N... ${fmtMode(s1.mode)} ${fmtMode(s2.mode)} ${fmtMode(s3.mode)} ${fmtMode(d?.mode)} ${s1.oid.toString('hex')} ${s2.oid.toString('hex')} ${s3.oid.toString('hex')} ${relPath}\0`,
      );
      continue;
    }
    const h = headFiles.get(relPath);
    const idx = stageZero.get(relPath);
    const d = diskFiles.get(relPath);
    if (h === undefined && idx === undefined) {
      if (d !== undefined) untrackedRecords.push(`? ${relPath}\0`);
      continue;
    }
    if (idx?.mode === 0o160000 || h?.mode === 0o160000) {
      const x = h === undefined ? 'A' : idx === undefined ? 'D' : sameItem(h, idx) ? '.' : 'M';
      const subPresent = lstatSync(join(canonicalRoot, relPath, '.git'), { throwIfNoEntry: false }) !== undefined;
      if (subPresent) return undefined;
      if (x !== '.') {
        const oidH = h !== undefined ? h.oid.toString('hex') : zeroOid;
        const oidI = idx !== undefined ? idx.oid.toString('hex') : zeroOid;
        trackedRecords.push(`1 ${x}. S... ${fmtMode(h?.mode)} ${fmtMode(idx?.mode)} 000000 ${oidH} ${oidI} ${relPath}\0`);
      }
      continue;
    }
    if (sameItem(h, idx) && sameItem(idx, d)) continue;
    const x = h === undefined ? 'A' : idx === undefined ? 'D' : (h.mode !== idx.mode ? 'T' : (h.oid.equals(idx.oid) ? '.' : 'M'));
    const y = idx === undefined ? '.' : d === undefined ? 'D' : (idx.mode !== d.mode ? 'T' : (idx.oid.equals(d.oid) ? '.' : 'M'));
    if (x !== '.' || y !== '.') {
      const oidH = h !== undefined ? h.oid.toString('hex') : zeroOid;
      const oidI = idx !== undefined ? idx.oid.toString('hex') : zeroOid;
      trackedRecords.push(`1 ${x}${y} N... ${fmtMode(h?.mode)} ${fmtMode(idx?.mode)} ${fmtMode(d?.mode)} ${oidH} ${oidI} ${relPath}\0`);
    }
    if (idx === undefined && d !== undefined) {
      untrackedRecords.push(`? ${relPath}\0`);
    }
  }

  const headOidHeader = headSha ?? '(initial)';
  return `# branch.oid ${headOidHeader}\0# branch.head ${branchHeader}\0${trackedRecords.join('')}${untrackedRecords.join('')}`;
}

function tryStatusPorcelainV1SimpleSync(worktreeRoot: string, nulDelimited: boolean): string | undefined {
  const v2 = tryStatusPorcelainV2AllSync(worktreeRoot);
  if (v2 === undefined) return undefined;
  const records = v2.split('\0').filter(Boolean);
  const out: string[] = [];
  for (const rec of records) {
    if (rec.startsWith('# ')) continue;
    if (rec.startsWith('? ')) {
      const p = rec.slice(2);
      if (!nulDelimited && /[\x00-\x1f\x7f"\\]/.test(p)) return undefined;
      out.push(nulDelimited ? `?? ${p}\0` : `?? ${p}\n`);
    } else if (rec.startsWith('1 ')) {
      const parts = rec.split(' ');
      const xy = parts[1];
      const sub = parts[2];
      if (!xy || sub !== 'N...') return undefined;
      const p = parts.slice(8).join(' ');
      if (!nulDelimited && /[\x00-\x1f\x7f"\\]/.test(p)) return undefined;
      const v1xy = xy.replaceAll('.', ' ');
      out.push(nulDelimited ? `${v1xy} ${p}\0` : `${v1xy} ${p}\n`);
    } else {
      return undefined;
    }
  }
  return out.join('');
}

function tryRevParseColonTargetSync(cwd: string, target: string): string | undefined {
  const dirs = resolveLocalGitDirsSync(cwd);
  if (dirs === undefined) return undefined;
  const repoFmt = detectRepoObjectFormatSync(dirs.commonDir);
  if (repoFmt === undefined) return undefined;
  if (target.startsWith(':')) {
    let stage: 0 | 1 | 2 | 3 = 0;
    let relPath = target.slice(1);
    const stageMatch = /^([0-3]):([\s\S]+)$/.exec(relPath);
    if (stageMatch?.[1] !== undefined && stageMatch[2] !== undefined) {
      stage = Number(stageMatch[1]) as 0 | 1 | 2 | 3;
      relPath = stageMatch[2];
    }
    const indexPath = join(dirs.gitDir, 'index');
    if (!statSync(indexPath, { throwIfNoEntry: false })?.isFile()) return undefined;
    let entries: GeneralIndexEntry[] | undefined;
    try { entries = parseGeneralDircV2Index(readFileSync(indexPath), repoFmt); } catch { return undefined; }
    const found = entries?.find((e) => e.stage === stage && e.path === relPath);
    return found === undefined ? undefined : `${found.oid.toString('hex')}\n`;
  }
  const colon = target.indexOf(':');
  if (colon <= 0) return undefined;
  const rev = target.slice(0, colon);
  const relPath = target.slice(colon + 1);
  if (!relPath || rev.includes('^') || rev.includes('~')) return undefined;
  const commitSha = tryResolveLooseCommitSync(cwd, rev);
  const objectsDirs = resolveObjectsDirs(dirs.commonDir);
  if (commitSha === undefined || objectsDirs === undefined) return undefined;
  let curTree = readLooseCommitTreeInDirs(objectsDirs, commitSha);
  if (curTree === undefined) return undefined;
  const parts = relPath.split('/');
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (!seg) return undefined;
    const map = parseLooseTreeMapInDirs(objectsDirs, curTree, true, true);
    const entry = map?.get(seg);
    if (entry === undefined) return undefined;
    if (i === parts.length - 1) return `${entry.oid}\n`;
    if (entry.mode !== '040000') return undefined;
    curTree = entry.oid;
  }
  return undefined;
}

function tryExtendedAddSync(
  worktreeRoot: string,
  dirs: LocalGitDirs,
  addArgs: readonly string[],
  env: NodeJS.ProcessEnv,
  listings: DirListings,
  freshConfig: () => string | undefined,
): string | undefined {
  const commonState = getSyncTurnCommonDirState(dirs.commonDir);
  const repoFmt = commonState.objectFormat;
  if (repoFmt === undefined) return undefined;
  const localCfg = commonState.rawConfig;
  if (
    localCfg === '' || !/^\s*bare\s*=\s*false\s*$/im.test(localCfg)
    || /\[(?:include|includeIf|filter|submodule)\b|^\s*(?:autocrlf|safecrlf|eol|excludesfile|attributesfile|worktree)\s*=/im.test(localCfg)
  ) {
    return undefined;
  }
  const safety = inspectWorktreeConfigSafetySync(dirs, env, true);
  if (!safety.safeForCleanCheck || !safety.safeForUntrackedList) return undefined;
  if (statSync(join(worktreeRoot, '.gitattributes'), { throwIfNoEntry: false }) !== undefined) return undefined;

  const indexPath = join(dirs.gitDir, 'index');
  let existing: GeneralIndexEntry[] = [];
  if (statSync(indexPath, { throwIfNoEntry: false })?.isFile()) {
    let parsed: GeneralIndexEntry[] | undefined;
    try { parsed = parseGeneralDircV2Index(readFileSync(indexPath), repoFmt); } catch { return undefined; }
    if (parsed === undefined || parsed.some((e) => e.stage !== 0)) return undefined;
    existing = parsed;
  }
  const byPath = new Map<string, GeneralIndexEntry>(existing.map((e) => [e.path, e]));

  if (addArgs.length === 1 && (addArgs[0] === '-u' || addArgs[0] === '--update')) {
    const payloads: Buffer[] = [];
    for (const [relPath, entry] of [...byPath.entries()]) {
      if (entry.mode === 0o160000 || relPath === '.gitattributes' || relPath.endsWith('/.gitattributes')) return undefined;
      if (relPath.includes('/')) {
        let parentCur = worktreeRoot;
        const segs = relPath.split('/');
        for (let i = 0; i < segs.length - 1; i++) {
          const seg = segs[i];
          if (!seg) return undefined;
          parentCur = join(parentCur, seg);
          if (statSync(join(parentCur, '.gitattributes'), { throwIfNoEntry: false }) !== undefined) return undefined;
        }
      }
      const full = join(worktreeRoot, relPath);
      if (lstatSync(full, { throwIfNoEntry: false }) === undefined) {
        byPath.delete(relPath);
      } else {
        const hashed = hashDiskItemSync(full, repoFmt, entry.mode);
        if (hashed === undefined) return undefined;
        payloads.push(hashed.payload);
        byPath.set(relPath, { path: relPath, pathBuf: entry.pathBuf, mode: hashed.mode, stage: 0, oid: hashed.oid });
      }
    }
    for (const p of payloads) writeLooseSha1ObjectSync(dirs.commonDir, p, repoFmt);
    return writeGeneralDircV2Index(indexPath, [...byPath.values()], repoFmt, worktreeRoot) ? '' : undefined;
  }

  let force = false;
  let stageAll = false;
  const specs: string[] = [];
  let afterDashDash = false;
  for (const arg of addArgs) {
    if (!afterDashDash && arg === '--') { afterDashDash = true; continue; }
    if (!afterDashDash && (arg === '-f' || arg === '--force')) { force = true; continue; }
    if (!afterDashDash && (arg === '-A' || arg === '--all' || arg === '.')) { stageAll = true; continue; }
    if (!afterDashDash && arg.startsWith('-')) return undefined;
    specs.push(arg);
  }
  if (addArgs.includes('.') && specs.some((spec) => spec !== '.')) return undefined;
  if (stageAll && specs.length === 0) specs.push('.');
  if (specs.length === 0) return undefined;

  if (!force && localExcludesMayApply(dirs, freshConfig())) return undefined;
  const ignoreText = force ? '' : readRootIgnoreText(worktreeRoot);
  if (ignoreText === undefined) return undefined;
  const ignoreMatcher = parseLiteralIgnoreText(ignoreText, isExplicitlyCaseSensitive(localCfg));
  if (ignoreMatcher === undefined) return undefined;
  const trackedDirs = new Set(force ? [] : existing.map((e) => dirname(e.path)));
  const ignoredTrackedDirs = new Set([...trackedDirs].filter((dir) => dir !== '.' && ignoreMatcher(dir, true)));
  const gitlinks = new Set(existing.filter((e) => e.mode === 0o160000).map((e) => e.path));
  const trackedFiles = new Set(existing.filter((e) => e.mode !== 0o160000).map((e) => e.path));
  const trackedParents = new Set(existing.flatMap((e) => parentsOf(e.path)));
  const hasCaseAlias = caseAliasFinder(existing.map((e) => e.path));

  const payloads: Buffer[] = [];
  let aborted = false;
  const stageTarget = (relPath: string, needsDirectory = false): void => {
    if (aborted) return;
    const full = relPath === '.' ? worktreeRoot : join(worktreeRoot, relPath);
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (needsDirectory && (trackedFiles.has(relPath) || !(st?.isDirectory() ?? trackedParents.has(relPath)))) { aborted = true; return; }
    const isNested = relPath !== '.' && st?.isDirectory() === true && lstatSync(join(full, '.git'), { throwIfNoEntry: false }) !== undefined;
    if (
      parentsOf(relPath).some((parent) => gitlinks.has(parent))
      || (st !== undefined && (isNested ? trackedParents : gitlinks).has(relPath))
    ) { aborted = true; return; }
    const matches = (k: string): boolean => relPath === '.' || k === relPath || k.startsWith(`${relPath}/`);
    if (
      !force && (
        (relPath !== '.' && st?.isDirectory() === true && ignoreMatcher(relPath, true))
        || (ignoredTrackedDirs.size > 0 && existing.some((e) => matches(e.path) && ignoredTrackedDirs.has(dirname(e.path))))
      )
    ) { aborted = true; return; }
    if (st === undefined) {
      if (relPath !== '.') {
        if (!existing.some((e) => matches(e.path))) { aborted = true; return; }
        for (const k of [...byPath.keys()]) {
          if (matches(k)) byPath.delete(k);
        }
      }
      return;
    }
    if (
      !force && (st.isDirectory() || !byPath.has(relPath))
      && relPath.split('/').some((_, depth, parts) => depth > 0 && existsSync(join(worktreeRoot, ...parts.slice(0, depth), '.gitignore')))
    ) { aborted = true; return; }
    if (isNested) {
      const subHead = tryResolveLooseCommitSync(full, 'HEAD');
      if (subHead === undefined || subHead.length !== (repoFmt === 'sha256' ? 64 : 40)) { aborted = true; return; }
      for (const k of [...byPath.keys()]) {
        if (k.startsWith(`${relPath}/`)) byPath.delete(k);
      }
      byPath.set(relPath, {
        path: relPath,
        pathBuf: Buffer.from(relPath, 'utf8'),
        mode: 0o160000,
        stage: 0,
        oid: Buffer.from(subHead, 'hex'),
      });
      return;
    }
    if (st.isDirectory()) {
      const prefix = relPath === '.' ? '' : relPath;
      if (prefix !== '') byPath.delete(prefix);
      const seenDisk = new Set<string>();
      const skippedFolded = new Set<string>();
      const skipsIgnored = (rel: string, isDir: boolean): boolean => {
        if (byPath.has(rel) || !ignoreMatcher(rel, isDir)) return false;
        if (!ignoreMatcher(rel, isDir, true)) aborted = true;
        skippedFolded.add(rel.toLowerCase());
        return true;
      };
      const walkDir = (dirFull: string, curRel: string, atRoot: boolean): void => {
        if (aborted) return;
        let names: string[];
        try { names = readdirSync(dirFull); } catch { aborted = true; return; }
        for (const name of names) {
          if (aborted) return;
          if (atRoot && name === '.git') continue;
          if (name === '.git' || name !== name.normalize('NFC')) { aborted = true; return; }
          if (!atRoot && (name === '.gitignore' || name === '.gitattributes')) { aborted = true; return; }
          const childFull = join(dirFull, name);
          const childRel = curRel === '' ? name : `${curRel}/${name}`;
          if (prefix !== '' && hasCaseAlias(childRel)) { aborted = true; return; }
          const cst = lstatSync(childFull, { throwIfNoEntry: false });
          if (cst === undefined) { aborted = true; return; }
          if (gitlinks.has(childRel) && (!cst.isDirectory() || lstatSync(join(childFull, '.git'), { throwIfNoEntry: false }) === undefined)) {
            aborted = true;
            return;
          }
          if (cst.isDirectory()) {
            if (skipsIgnored(childRel, true)) continue;
            if (lstatSync(join(childFull, '.git'), { throwIfNoEntry: false }) !== undefined) {
              stageTarget(childRel);
              if (byPath.has(childRel)) seenDisk.add(childRel);
              continue;
            }
            walkDir(childFull, childRel, false);
          } else if (cst.isFile() || cst.isSymbolicLink()) {
            if (skipsIgnored(childRel, false)) continue;
            const hashed = hashDiskItemSync(childFull, repoFmt, byPath.get(childRel)?.mode);
            if (hashed === undefined) { aborted = true; return; }
            payloads.push(hashed.payload);
            seenDisk.add(childRel);
            byPath.set(childRel, {
              path: childRel,
              pathBuf: Buffer.from(childRel, 'utf8'),
              mode: hashed.mode,
              stage: 0,
              oid: hashed.oid,
            });
          } else {
            aborted = true;
            return;
          }
        }
      };
      walkDir(full, prefix, relPath === '.');
      if (!aborted) {
        for (const k of [...byPath.keys()]) {
          if ((prefix === '' || k.startsWith(`${prefix}/`)) && !seenDisk.has(k)) {
            if (skippedFolded.has(k.toLowerCase())) { aborted = true; return; }
            byPath.delete(k);
          }
        }
      }
      return;
    }
    if (st.isFile() || st.isSymbolicLink()) {
      if (!force && !byPath.has(relPath) && ignoreMatcher(relPath, false)) { aborted = true; return; }
      for (const k of [...byPath.keys()]) {
        if (k.startsWith(`${relPath}/`)) byPath.delete(k);
      }
      const hashed = hashDiskItemSync(full, repoFmt, byPath.get(relPath)?.mode);
      if (hashed === undefined) { aborted = true; return; }
      payloads.push(hashed.payload);
      byPath.set(relPath, {
        path: relPath,
        pathBuf: Buffer.from(relPath, 'utf8'),
        mode: hashed.mode,
        stage: 0,
        oid: hashed.oid,
      });
      return;
    }
    aborted = true;
  };

  for (const rawSpec of specs) {
    if (rawSpec !== rawSpec.normalize('NFC')) return undefined;
    const cleaned = rawSpec === '.' ? '.' : rawSpec.replace(/\/+$/, '');
    if (cleaned !== '.' && (cleaned.startsWith('/') || cleaned.split('/').some((s) => s === '' || s === '.' || s === '..' || s === '.git'))) {
      return undefined;
    }
    if (parentsOf(cleaned).some((parent) => byPath.has(parent))) return undefined;
    if (cleaned !== '.' && (hasCaseAlias(cleaned) || needsNativePathLookup(worktreeRoot, cleaned, listings))) return undefined;
    if (hasAttributesAbove(worktreeRoot, cleaned) || needsWindowsAttributes(dirs, worktreeRoot, [], existing.map((e) => e.path))) return undefined;
    stageTarget(cleaned, cleaned !== rawSpec);
    if (aborted) return undefined;
  }
  for (const p of payloads) writeLooseSha1ObjectSync(dirs.commonDir, p, repoFmt);
  return writeGeneralDircV2Index(indexPath, [...byPath.values()], repoFmt, worktreeRoot) ? '' : undefined;
}

function tryMergeTwoLooseFlatTreesSync(
  objectsDirs: readonly string[],
  repoFmt: 'sha1' | 'sha256',
  shaA: string,
  shaB: string,
  pending: Map<string, Buffer>,
  explicitBaseSha?: string,
  flatA?: ReadonlyMap<string, DiskFileEntry>,
): { readonly treeSha: string; readonly flat: ReadonlyMap<string, DiskFileEntry> } | undefined {
  let baseSha: string | undefined = explicitBaseSha;
  if (baseSha === undefined) {
    const collectAnc = (start: string): Map<string, readonly string[]> | undefined => {
      const map = new Map<string, readonly string[]>();
      const q = [start];
      while (q.length > 0) {
        if (map.size > 64) return undefined;
        const cur = q.shift();
        if (cur === undefined || map.has(cur)) continue;
        const parents = readLooseCommitParentsInDirs(objectsDirs, cur);
        if (parents === undefined) return undefined;
        map.set(cur, parents);
        for (const p of parents) if (!map.has(p)) q.push(p);
      }
      return map;
    };
    const ancA = collectAnc(shaA);
    const ancB = collectAnc(shaB);
    if (ancA === undefined || ancB === undefined) return undefined;
    const common = [...ancA.keys()].filter((c) => ancB.has(c));
    const dominated = new Set<string>();
    for (const c of common) {
      const q = [...(ancA.get(c) ?? [])];
      while (q.length > 0) {
        const p = q.shift();
        if (p === undefined || dominated.has(p)) continue;
        dominated.add(p);
        for (const gp of ancA.get(p) ?? []) q.push(gp);
      }
    }
    const best = common.filter((c) => !dominated.has(c));
    if (best.length !== 1 || best[0] === undefined) return undefined;
    baseSha = best[0];
  }

  const flattenCommit = (sha: string): ReadonlyMap<string, DiskFileEntry> | undefined => {
    const tree = readLooseCommitTreeInDirs(objectsDirs, sha);
    return tree === undefined ? undefined : flattenLooseGeneralTreeSync(objectsDirs, tree, repoFmt);
  };
  const mapBase = flattenCommit(baseSha);
  const mapA = flatA ?? flattenCommit(shaA);
  const mapB = flattenCommit(shaB);
  if (mapBase === undefined || mapA === undefined || mapB === undefined) return undefined;
  for (const m of [mapBase, mapA, mapB]) {
    for (const [k, v] of m) {
      if (k.endsWith('.gitattributes') || (v.mode !== 0o100644 && v.mode !== 0o100755)) return undefined;
    }
  }

  const same = (
    x: DiskFileEntry | undefined,
    y: DiskFileEntry | undefined,
  ): boolean => x !== undefined && y !== undefined && x.mode === y.mode && x.oid.equals(y.oid);

  const pairRenames = (
    side: ReadonlyMap<string, DiskFileEntry>,
  ): { readonly baseToSide: Map<string, string>; readonly usedAdds: Set<string> } | undefined => {
    const delByKey = new Map<string, string[]>();
    for (const [p, e] of mapBase) {
      if (!side.has(p)) {
        const k = `${e.mode}:${e.oid.toString('hex')}`;
        delByKey.set(k, [...(delByKey.get(k) ?? []), p]);
      }
    }
    const addByKey = new Map<string, string[]>();
    for (const [p, e] of side) {
      if (!mapBase.has(p)) {
        const k = `${e.mode}:${e.oid.toString('hex')}`;
        addByKey.set(k, [...(addByKey.get(k) ?? []), p]);
      }
    }
    const baseToSide = new Map<string, string>();
    const usedAdds = new Set<string>();
    for (const [k, ds] of delByKey) {
      const as = addByKey.get(k);
      if (as === undefined) continue;
      if (ds.length !== 1 || as.length !== 1 || ds[0] === undefined || as[0] === undefined) return undefined;
      baseToSide.set(ds[0], as[0]);
      usedAdds.add(as[0]);
    }
    return { baseToSide, usedAdds };
  };

  const renA = pairRenames(mapA);
  const renB = pairRenames(mapB);
  if (renA === undefined || renB === undefined) return undefined;

  const merged = new Map<string, DiskFileEntry>();
  for (const [basePath, baseEntry] of mapBase) {
    const pA = mapA.has(basePath) ? basePath : renA.baseToSide.get(basePath);
    const pB = mapB.has(basePath) ? basePath : renB.baseToSide.get(basePath);
    const eA = pA === undefined ? undefined : mapA.get(pA);
    const eB = pB === undefined ? undefined : mapB.get(pB);
    if (eA === undefined && eB === undefined) continue;
    if (eA === undefined || eB === undefined || pA === undefined || pB === undefined) {
      if (eA === undefined && pB === basePath && same(eB, baseEntry)) continue;
      if (eB === undefined && pA === basePath && same(eA, baseEntry)) continue;
      return undefined;
    }
    let finalPath: string;
    if (pA === pB) finalPath = pA;
    else if (pA === basePath) finalPath = pB;
    else if (pB === basePath) finalPath = pA;
    else return undefined;

    let finalEntry: DiskFileEntry | undefined;
    if (!same(eA, eB) && !same(eA, baseEntry) && !same(eB, baseEntry)) {
      if (eA.mode === baseEntry.mode && eB.mode === baseEntry.mode) {
        const baseBytes = readLooseBlobBytesInDirs(objectsDirs, baseEntry.oid.toString('hex'));
        const pendingA = pending.get(eA.oid.toString('hex'));
        const bytesA = pendingA?.subarray(pendingA.indexOf(0) + 1) ?? readLooseBlobBytesInDirs(objectsDirs, eA.oid.toString('hex'));
        const bytesB = readLooseBlobBytesInDirs(objectsDirs, eB.oid.toString('hex'));
        if (
          baseBytes !== undefined && bytesA !== undefined && bytesB !== undefined
          && baseBytes.length <= 8000 && bytesA.length <= 8000 && bytesB.length <= 8000
          && !baseBytes.includes(0) && !bytesA.includes(0) && !bytesB.includes(0)
        ) {
          const baseLines = splitExactDiffLines(baseBytes);
          const linesA = splitExactDiffLines(bytesA);
          const linesB = splitExactDiffLines(bytesB);
          if (baseLines !== undefined && linesA !== undefined && linesB !== undefined) {
            const hunksA = computeUniqueAnchorDiffHunks(baseLines, linesA);
            const hunksB = computeUniqueAnchorDiffHunks(baseLines, linesB);
            if (hunksA !== undefined && hunksB !== undefined) {
              let separated = true;
              for (const ha of hunksA) {
                for (const hb of hunksB) {
                  const aEnd = ha.oldIndex + ha.oldCount;
                  const bEnd = hb.oldIndex + hb.oldCount;
                  if (!(aEnd < hb.oldIndex || bEnd < ha.oldIndex)) {
                    separated = false;
                    break;
                  }
                }
                if (!separated) break;
              }
              if (separated) {
                const combined = [
                  ...hunksA.map((h) => ({ h, src: linesA })),
                  ...hunksB.map((h) => ({ h, src: linesB })),
                ].sort((x, y) => x.h.oldIndex - y.h.oldIndex);
                const outLines: string[] = [];
                let curOld = 0;
                for (const { h, src } of combined) {
                  for (let i = curOld; i < h.oldIndex; i++) outLines.push(baseLines[i] ?? '');
                  for (let j = h.newIndex; j < h.newIndex + h.newCount; j++) outLines.push(src[j] ?? '');
                  curOld = h.oldIndex + h.oldCount;
                }
                for (let i = curOld; i < baseLines.length; i++) outLines.push(baseLines[i] ?? '');
                const mergedContent = Buffer.from(outLines.join(''), 'utf8');
                const blobPayload = Buffer.concat([Buffer.from(`blob ${mergedContent.length}\0`, 'latin1'), mergedContent]);
                const oid = createHash(repoFmt).update(blobPayload).digest();
                pending.set(oid.toString('hex'), blobPayload);
                finalEntry = { mode: baseEntry.mode, oid };
              }
            }
          }
        }
      }
      if (finalEntry === undefined) return undefined;
    } else {
      finalEntry = same(eA, eB) ? eA : same(eA, baseEntry) ? eB : eA;
    }
    if (merged.has(finalPath)) return undefined;
    merged.set(finalPath, finalEntry);
  }
  for (const [pA, eA] of mapA) {
    if (mapBase.has(pA) || renA.usedAdds.has(pA)) continue;
    if (merged.has(pA) && !same(merged.get(pA), eA)) return undefined;
    merged.set(pA, eA);
  }
  for (const [pB, eB] of mapB) {
    if (mapBase.has(pB) || renB.usedAdds.has(pB)) continue;
    if (merged.has(pB)) {
      if (!same(merged.get(pB), eB)) return undefined;
      continue;
    }
    merged.set(pB, eB);
  }

  const idxEntries: GeneralIndexEntry[] = [...merged.entries()].map(([path, e]) => ({
    path,
    pathBuf: Buffer.from(path, 'utf8'),
    mode: e.mode,
    stage: 0,
    oid: e.oid,
  }));
  const payloads: Buffer[] = [];
  const treeOid = buildGeneralTreePayloadsSync(idxEntries, repoFmt, payloads);
  if (treeOid === undefined) return undefined;
  for (const p of payloads) pending.set(createHash(repoFmt).update(p).digest('hex'), p);
  return { treeSha: treeOid.toString('hex'), flat: merged };
}

function tryExecExtendedWave8GitSubcommandSync(
  cwd: string,
  rest: readonly string[],
  env: NodeJS.ProcessEnv,
  inline: {
    readonly inlineName: string | undefined;
    readonly inlineEmail: string | undefined;
    readonly inlineHooksNull: boolean;
    readonly inlineGpgFalse: boolean;
  },
): string | undefined {
  const sub = rest[0];
  if (/^(?:mv|merge|cherry-pick|rebase|rm|clean)$/.test(sub ?? '') && isUnsafeWindowsWorktree(cwd)) return undefined;

  if (sub === 'hash-object' && rest.includes('-w')) {
    if (process.platform === 'win32' && !rest.includes('--no-filters')) return undefined;
    const fileArgs = rest.slice(1).filter((a) => a !== '-w' && a !== '--no-filters' && a !== '--');
    if (fileArgs.length !== 1 || fileArgs[0] === undefined || fileArgs[0].startsWith('-')) return undefined;
    const dirs = resolveLocalGitDirsSync(cwd);
    if (dirs === undefined) return undefined;
    const repoFmt = detectRepoObjectFormatSync(dirs.commonDir);
    if (repoFmt === undefined) return undefined;
    const full = resolve(cwd, fileArgs[0]);
    const st = statSync(full, { throwIfNoEntry: false });
    if (!st?.isFile() || st.size > 1_100_000) return undefined;
    try {
      const content = readFileSync(full);
      const payload = Buffer.concat([Buffer.from(`blob ${content.length}\0`, 'latin1'), content]);
      writeLooseSha1ObjectSync(dirs.commonDir, payload, repoFmt);
      return `${createHash(repoFmt).update(payload).digest('hex')}\n`;
    } catch {
      return undefined;
    }
  }

  if (sub === 'update-index') {
    const dirs = resolveLocalGitDirsSync(cwd);
    if (dirs === undefined || statSync(join(dirs.gitDir, 'index.lock'), { throwIfNoEntry: false }) !== undefined) return undefined;
    const repoFmt = detectRepoObjectFormatSync(dirs.commonDir);
    if (repoFmt === undefined) return undefined;
    const oidHexLen = repoFmt === 'sha256' ? 64 : 40;
    let allowAdd = false;
    let modeStr: string | undefined;
    let oidStr: string | undefined;
    let targetPath: string | undefined;
    for (let i = 1; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === '--add') {
        allowAdd = true;
      } else if (arg === '--cacheinfo') {
        const next = rest[i + 1];
        if (next === undefined) return undefined;
        if (next.includes(',')) {
          const c1 = next.indexOf(',');
          const c2 = next.indexOf(',', c1 + 1);
          if (c1 <= 0 || c2 <= c1 + 1) return undefined;
          modeStr = next.slice(0, c1);
          oidStr = next.slice(c1 + 1, c2);
          targetPath = next.slice(c2 + 1);
          i += 1;
        } else {
          modeStr = next;
          oidStr = rest[i + 2];
          targetPath = rest[i + 3];
          i += 3;
        }
      } else {
        return undefined;
      }
    }
    if (!modeStr || !oidStr || !targetPath || oidStr.length !== oidHexLen || !/^[0-9a-f]+$/.test(oidStr)) return undefined;
    const numMode = modeStr === '100644'
      ? 0o100644
      : modeStr === '100755'
        ? 0o100755
        : modeStr === '120000'
          ? 0o120000
          : modeStr === '160000'
            ? 0o160000
            : undefined;
    if (numMode === undefined) return undefined;
    if (targetPath.startsWith('/') || targetPath.split('/').some((s) => s === '' || s === '.' || s === '..' || s === '.git')) {
      return undefined;
    }
    const indexPath = join(dirs.gitDir, 'index');
    let existing: GeneralIndexEntry[] = [];
    if (statSync(indexPath, { throwIfNoEntry: false })?.isFile()) {
      let parsed: GeneralIndexEntry[] | undefined;
      try { parsed = parseGeneralDircV2Index(readFileSync(indexPath), repoFmt); } catch { return undefined; }
      if (parsed === undefined) return undefined;
      existing = parsed;
    }
    const hadEntry = existing.some((e) => e.path === targetPath);
    if (!hadEntry && !allowAdd) return undefined;
    const filtered = existing.filter((e) => e.path !== targetPath);
    filtered.push({
      path: targetPath,
      pathBuf: Buffer.from(targetPath, 'utf8'),
      mode: numMode,
      stage: 0,
      oid: Buffer.from(oidStr, 'hex'),
    });
    return writeGeneralDircV2Index(indexPath, filtered, repoFmt, cwd) ? '' : undefined;
  }

  if (sub === 'read-tree' && rest.length === 2 && rest[1] !== undefined && !rest[1].startsWith('-')) {
    const dirs = resolveLocalGitDirsSync(cwd);
    if (dirs === undefined || statSync(join(dirs.gitDir, 'index.lock'), { throwIfNoEntry: false }) !== undefined) return undefined;
    const repoFmt = detectRepoObjectFormatSync(dirs.commonDir);
    const objectsDirs = resolveObjectsDirs(dirs.commonDir);
    if (repoFmt === undefined || objectsDirs === undefined) return undefined;
    const treeArg = rest[1];
    let treeSha: string | undefined;
    const maybeCommit = tryResolveLooseCommitSync(cwd, treeArg);
    if (maybeCommit !== undefined) {
      treeSha = readLooseCommitTreeInDirs(objectsDirs, maybeCommit);
    } else if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(treeArg)) {
      const raw = tryReadLooseObjectFromDirs(objectsDirs, treeArg, 262_144);
      if (raw !== undefined && raw.subarray(0, 5).toString('latin1') === 'tree ') treeSha = treeArg;
    }
    if (treeSha === undefined) return undefined;
    const flat = flattenLooseGeneralTreeSync(objectsDirs, treeSha, repoFmt);
    if (flat === undefined) return undefined;
    const entries: GeneralIndexEntry[] = [...flat.entries()].map(([path, e]) => ({
      path,
      pathBuf: Buffer.from(path, 'utf8'),
      mode: e.mode,
      stage: 0,
      oid: e.oid,
      rawStat: Buffer.alloc(40),
    }));
    return writeGeneralDircV2Index(join(dirs.gitDir, 'index'), entries, repoFmt) ? '' : undefined;
  }

  if (sub === 'mv' && rest.length === 3 && rest[1] !== undefined && rest[2] !== undefined && !rest[1].startsWith('-') && !rest[2].startsWith('-')) {
    const srcRel = rest[1];
    const dstRel = rest[2];
    if (
      srcRel.startsWith('/') || dstRel.startsWith('/')
      || srcRel.split('/').some((s) => s === '' || s === '.' || s === '..' || s === '.git')
      || dstRel.split('/').some((s) => s === '' || s === '.' || s === '..' || s === '.git' || isUnsafeWindowsEntry(s))
    ) return undefined;
    const dirs = resolveLocalGitDirsSync(cwd);
    if (dirs === undefined || statSync(join(dirs.gitDir, 'index.lock'), { throwIfNoEntry: false }) !== undefined) return undefined;
    const repoFmt = detectRepoObjectFormatSync(dirs.commonDir);
    if (repoFmt === undefined) return undefined;
    let canonicalCwd: string;
    try { canonicalCwd = realpathSync(cwd); } catch { return undefined; }
    const srcFull = join(canonicalCwd, srcRel);
    const dstFull = join(canonicalCwd, dstRel);
    const srcSt = lstatSync(srcFull, { throwIfNoEntry: false });
    if (!srcSt?.isFile() || lstatSync(dstFull, { throwIfNoEntry: false }) !== undefined) return undefined;
    const indexPath = join(dirs.gitDir, 'index');
    if (!statSync(indexPath, { throwIfNoEntry: false })?.isFile()) return undefined;
    let existing: GeneralIndexEntry[] | undefined;
    try { existing = parseGeneralDircV2Index(readFileSync(indexPath), repoFmt); } catch { return undefined; }
    if (existing === undefined || existing.some((e) => e.stage !== 0)) return undefined;
    const srcEntry = existing.find((e) => e.path === srcRel);
    if (srcEntry === undefined || existing.some((e) => e.path === dstRel)) return undefined;
    try {
      const hashed = hashDiskItemSync(srcFull, repoFmt, srcEntry.mode);
      if (hashed?.mode !== srcEntry.mode || !hashed.oid.equals(srcEntry.oid)) return undefined;
      mkdirSync(dirname(dstFull), { recursive: true });
      renameSync(srcFull, dstFull);
      writeLooseSha1ObjectSync(dirs.commonDir, hashed.payload, repoFmt);
      const next = existing.filter((e) => e.path !== srcRel);
      next.push({
        path: dstRel,
        pathBuf: Buffer.from(dstRel, 'utf8'),
        mode: hashed.mode,
        stage: 0,
        oid: hashed.oid,
      });
      return writeGeneralDircV2Index(indexPath, next, repoFmt, canonicalCwd) ? '' : undefined;
    } catch {
      return undefined;
    }
  }

  if (sub === 'branch' && rest.length === 2 && rest[1]?.startsWith('--set-upstream-to=')) {
    const upstream = rest[1].slice('--set-upstream-to='.length);
    if (!upstream || !isSimpleValidBranchName(upstream)) return undefined;
    const dirs = resolveLocalGitDirsSync(cwd);
    if (dirs === undefined) return undefined;
    if (!statSync(join(dirs.commonDir, 'refs', 'heads', upstream), { throwIfNoEntry: false })?.isFile()) return undefined;
    try {
      const headRaw = readFileSync(join(dirs.gitDir, 'HEAD'), 'utf8').replace(/\r?\n$/, '');
      if (!headRaw.startsWith('ref: refs/heads/')) return undefined;
      const curBranch = headRaw.slice('ref: refs/heads/'.length);
      if (!isSimpleValidBranchName(curBranch)) return undefined;
      const cfgPath = join(dirs.commonDir, 'config');
      const cfg = readFileSync(cfgPath, 'utf8');
      if (/\[(?:include|includeIf)\b/i.test(cfg)) return undefined;
      const nl = cfg.endsWith('\n') ? '' : '\n';
      writeFileSync(cfgPath, `${cfg}${nl}[branch "${curBranch}"]\n\tremote = .\n\tmerge = refs/heads/${upstream}\n`);
      return `branch '${curBranch}' set up to track '${upstream}'.\n`;
    } catch {
      return undefined;
    }
  }

  if (sub === 'diff' && rest.length === 3 && rest[1] === '--cached' && rest[2] === '--name-only') {
    const dirs = resolveLocalGitDirsSync(cwd);
    if (dirs === undefined) return undefined;
    const repoFmt = detectRepoObjectFormatSync(dirs.commonDir);
    const objectsDirs = resolveObjectsDirs(dirs.commonDir);
    const headSha = tryResolveLooseCommitSync(cwd, 'HEAD');
    if (repoFmt === undefined || objectsDirs === undefined || headSha === undefined) return undefined;
    const headTree = readLooseCommitTreeInDirs(objectsDirs, headSha);
    if (headTree === undefined) return undefined;
    const headFlat = flattenLooseGeneralTreeSync(objectsDirs, headTree, repoFmt);
    if (headFlat === undefined) return undefined;
    const indexPath = join(dirs.gitDir, 'index');
    let idx: GeneralIndexEntry[] = [];
    if (statSync(indexPath, { throwIfNoEntry: false })?.isFile()) {
      let parsed: GeneralIndexEntry[] | undefined;
      try { parsed = parseGeneralDircV2Index(readFileSync(indexPath), repoFmt); } catch { return undefined; }
      if (parsed === undefined || parsed.some((e) => e.stage !== 0)) return undefined;
      idx = parsed;
    }
    const idxMap = new Map(idx.map((e) => [e.path, e]));
    const names = [...new Set([...headFlat.keys(), ...idxMap.keys()])].sort();
    const changed: string[] = [];
    for (const name of names) {
      if (/[\x00-\x1f\x7f"\\]/.test(name)) return undefined;
      const h = headFlat.get(name);
      const i = idxMap.get(name);
      if (h === undefined || i === undefined || h.mode !== i.mode || !h.oid.equals(i.oid)) {
        changed.push(name);
      }
    }
    return changed.length === 0 ? '' : `${changed.join('\n')}\n`;
  }

  if (sub === 'diff' && rest.length === 5 && rest[1] === '--name-status' && rest[2] === '-M' && rest[3] !== undefined && rest[4] !== undefined) {
    const dirs = resolveLocalGitDirsSync(cwd);
    if (dirs === undefined) return undefined;
    const repoFmt = detectRepoObjectFormatSync(dirs.commonDir);
    const objectsDirs = resolveObjectsDirs(dirs.commonDir);
    if (repoFmt === undefined || objectsDirs === undefined) return undefined;
    const shaA = tryResolveLooseCommitSync(cwd, rest[3]);
    const shaB = tryResolveLooseCommitSync(cwd, rest[4]);
    if (shaA === undefined || shaB === undefined) return undefined;
    const tA = readLooseCommitTreeInDirs(objectsDirs, shaA);
    const tB = readLooseCommitTreeInDirs(objectsDirs, shaB);
    if (tA === undefined || tB === undefined) return undefined;
    const mapA = flattenLooseGeneralTreeSync(objectsDirs, tA, repoFmt);
    const mapB = flattenLooseGeneralTreeSync(objectsDirs, tB, repoFmt);
    if (mapA === undefined || mapB === undefined) return undefined;
    const del: { readonly path: string; readonly key: string }[] = [];
    const add: { readonly path: string; readonly key: string }[] = [];
    const lines: { readonly sortPath: string; readonly text: string }[] = [];
    for (const [p, a] of mapA) {
      if (/[\x00-\x1f\x7f"\\]/.test(p)) return undefined;
      const b = mapB.get(p);
      if (b === undefined) del.push({ path: p, key: `${a.mode}:${a.oid.toString('hex')}` });
      else if (a.mode !== b.mode || !a.oid.equals(b.oid)) {
        if (a.mode !== b.mode && !a.oid.equals(b.oid)) return undefined;
        lines.push({ sortPath: p, text: `${a.mode !== b.mode ? 'T' : 'M'}\t${p}` });
      }
    }
    for (const [p, b] of mapB) {
      if (/[\x00-\x1f\x7f"\\]/.test(p)) return undefined;
      if (!mapA.has(p)) add.push({ path: p, key: `${b.mode}:${b.oid.toString('hex')}` });
    }
    const usedAdd = new Set<string>();
    const usedDel = new Set<string>();
    for (const d of del) {
      const matches = add.filter((a) => a.key === d.key);
      const sameDel = del.filter((x) => x.key === d.key);
      if (matches.length === 1 && sameDel.length === 1 && matches[0] !== undefined) {
        usedDel.add(d.path);
        usedAdd.add(matches[0].path);
        lines.push({ sortPath: matches[0].path, text: `R100\t${d.path}\t${matches[0].path}` });
      }
    }
    if (del.some((d) => !usedDel.has(d.path)) && add.some((a) => !usedAdd.has(a.path))) return undefined;
    for (const d of del) if (!usedDel.has(d.path)) lines.push({ sortPath: d.path, text: `D\t${d.path}` });
    for (const a of add) if (!usedAdd.has(a.path)) lines.push({ sortPath: a.path, text: `A\t${a.path}` });
    lines.sort((x, y) => Buffer.compare(Buffer.from(x.sortPath, 'utf8'), Buffer.from(y.sortPath, 'utf8')));
    return lines.length === 0 ? '' : `${lines.map((l) => l.text).join('\n')}\n`;
  }

  if (sub === 'merge-tree' && rest.length === 4 && rest[1] === '--write-tree' && rest[2] !== undefined && rest[3] !== undefined) {
    const dirs = resolveLocalGitDirsSync(cwd);
    if (dirs === undefined) return undefined;
    const repoFmt = detectRepoObjectFormatSync(dirs.commonDir);
    const objectsDirs = resolveObjectsDirs(dirs.commonDir);
    if (repoFmt === undefined || objectsDirs === undefined) return undefined;
    const shaA = tryResolveLooseCommitSync(cwd, rest[2]);
    const shaB = tryResolveLooseCommitSync(cwd, rest[3]);
    if (shaA === undefined || shaB === undefined) return undefined;
    const pending = new Map<string, Buffer>();
    const outcome = tryMergeTwoLooseFlatTreesSync(objectsDirs, repoFmt, shaA, shaB, pending);
    if (outcome === undefined) return undefined;
    for (const payload of pending.values()) writeLooseSha1ObjectSync(dirs.commonDir, payload, repoFmt);
    return `${outcome.treeSha}\n`;
  }

  if (sub === 'merge') {
    let quiet = false;
    let noFf = false;
    let noEdit = false;
    let msg: string | undefined;
    let targetArg: string | undefined;
    for (let i = 1; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) return undefined;
      if (arg === '-q' || arg === '--quiet') quiet = true;
      else if (arg === '--no-ff') noFf = true;
      else if (arg === '--no-edit') noEdit = true;
      else if (arg === '-m') {
        msg = rest[++i];
        if (msg === undefined) return undefined;
      } else if (!arg.startsWith('-') && targetArg === undefined) {
        targetArg = arg;
      } else {
        return undefined;
      }
    }
    if (targetArg === undefined) return undefined;
    const dirs = resolveLocalGitDirsSync(cwd);
    if (dirs === undefined || hasPackedRefsTurnSync(dirs.commonDir)) return undefined;
    if (statSync(join(dirs.gitDir, 'index.lock'), { throwIfNoEntry: false }) !== undefined) return undefined;
    if (statSync(join(dirs.gitDir, 'MERGE_HEAD'), { throwIfNoEntry: false }) !== undefined) return undefined;
    let canonicalCwd: string;
    try { canonicalCwd = realpathSync(cwd); } catch { return undefined; }
    let localCfg = '';
    try { localCfg = readFileSync(join(dirs.commonDir, 'config'), 'utf8'); } catch { return undefined; }
    const repoFmt = detectRepoObjectFormatSync(dirs.commonDir);
    if (repoFmt === undefined || localCfg === '' || !/^\s*bare\s*=\s*false\s*$/im.test(localCfg)) return undefined;
    const parsedLocal = parsePlainLocalCommitConfig(localCfg);
    if (parsedLocal === undefined) return undefined;
    const hooksDisabled = inline.inlineHooksNull || parsedLocal.hooksPath === '/dev/null';
    if (!hooksDisabled) {
      if (parsedLocal.hooksPath !== undefined || inspectGlobalHooksOrGpgSync(env).hasHooksPath) return undefined;
      if (statSync(join(dirs.commonDir, 'hooks', 'post-merge'), { throwIfNoEntry: false }) !== undefined) return undefined;
    }
    const headSha = tryResolveLooseCommitSync(canonicalCwd, 'HEAD');
    const otherSha = tryResolveLooseCommitSync(canonicalCwd, targetArg);
    const objectsDirs = resolveObjectsDirs(dirs.commonDir);
    if (headSha === undefined || otherSha === undefined || objectsDirs === undefined) return undefined;
    if (tryStatusPorcelainV1SimpleSync(canonicalCwd, false) !== '') return undefined;
    if (!noFf && (noEdit || msg !== undefined)) {
      if (isCleanWorktreeAtHeadSync(canonicalCwd, dirs, headSha, env) === undefined) return undefined;
      if (headSha === otherSha || checkLooseAncestryInDirs(objectsDirs, otherSha, headSha) === true) {
        return quiet ? '' : 'Already up to date.\n';
      }
      if (checkLooseAncestryInDirs(objectsDirs, headSha, otherSha) === true) {
        let headRaw = '';
        try { headRaw = readFileSync(join(dirs.gitDir, 'HEAD'), 'utf8').replace(/\r?\n$/, ''); } catch { return undefined; }
        const refFile = headRaw.startsWith('ref: refs/heads/')
          ? join(dirs.commonDir, headRaw.slice('ref: '.length))
          : (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(headRaw) ? join(dirs.gitDir, 'HEAD') : undefined);
        if (refFile === undefined) return undefined;
        const headTreeSha = readLooseCommitTreeInDirs(objectsDirs, headSha);
        const otherTreeSha = readLooseCommitTreeInDirs(objectsDirs, otherSha);
        const headFlat = headTreeSha === undefined ? undefined : flattenLooseGeneralTreeSync(objectsDirs, headTreeSha, repoFmt);
        const otherFlat = otherTreeSha === undefined ? undefined : flattenLooseGeneralTreeSync(objectsDirs, otherTreeSha, repoFmt);
        if (headFlat === undefined || otherFlat === undefined) return undefined;
        if (userAttributesMayApply(canonicalCwd, dirs.commonDir) || [...otherFlat.values()].some((e) => e.mode !== 0o100644 && e.mode !== 0o100755)) return undefined;
        try {
          if (!canUpdateLooseFiles(canonicalCwd, objectsDirs, headFlat.keys(), otherFlat)) return undefined;
          removeDroppedFilesSync(canonicalCwd, headFlat, otherFlat);
          if (!writeLooseTreeFilesAndIndexSync(canonicalCwd, objectsDirs, otherFlat, join(dirs.gitDir, 'index'), repoFmt)) return undefined;
          mkdirSync(dirname(refFile), { recursive: true });
          writeFileSync(refFile, `${otherSha}\n`);
          return quiet ? '' : 'Fast-forward\n';
        } catch {
          return undefined;
        }
      }
    }
    const pending = new Map<string, Buffer>();
    const outcome = tryMergeTwoLooseFlatTreesSync(objectsDirs, repoFmt, headSha, otherSha, pending);
    if (outcome === undefined) return undefined;
    if (!noFf && !noEdit && msg === undefined) return undefined;
    const subject = msg ?? tryDefaultMergeSubjectSync(canonicalCwd, dirs, env, targetArg, headSha, otherSha);
    if (subject === undefined) return undefined;
    const authorName = env.GIT_AUTHOR_NAME ?? inline.inlineName ?? parsedLocal.userName;
    const authorEmail = env.GIT_AUTHOR_EMAIL ?? inline.inlineEmail ?? parsedLocal.userEmail;
    if (!authorName || !authorEmail || /[\r\n<>]/.test(authorName) || /[\r\n<>]/.test(authorEmail)) return undefined;
    let headRaw = '';
    try { headRaw = readFileSync(join(dirs.gitDir, 'HEAD'), 'utf8').replace(/\r?\n$/, ''); } catch { return undefined; }
    const refFile = headRaw.startsWith('ref: refs/heads/')
      ? join(dirs.commonDir, headRaw.slice('ref: '.length))
      : (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(headRaw) ? join(dirs.gitDir, 'HEAD') : undefined);
    if (refFile === undefined) return undefined;
    const headTreeSha = readLooseCommitTreeInDirs(objectsDirs, headSha);
    const headFlat = headTreeSha === undefined ? undefined : flattenLooseGeneralTreeSync(objectsDirs, headTreeSha, repoFmt);
    if (headFlat === undefined) return undefined;
    const ts = Math.floor(Date.now() / 1000);
    const mergeMsg = `${subject.replace(/\n$/, '')}\n`;
    const commitBody = Buffer.from(
      `tree ${outcome.treeSha}\nparent ${headSha}\nparent ${otherSha}\nauthor ${authorName} <${authorEmail}> ${ts} +0000\ncommitter ${authorName} <${authorEmail}> ${ts} +0000\n\n${mergeMsg}`,
      'utf8',
    );
    const commitPayload = Buffer.concat([Buffer.from(`commit ${commitBody.length}\0`, 'latin1'), commitBody]);
    const commitSha = createHash(repoFmt).update(commitPayload).digest('hex');
    try {
      if (!canUpdateLooseFiles(canonicalCwd, objectsDirs, headFlat.keys(), outcome.flat, pending)) return undefined;
      for (const payload of pending.values()) writeLooseSha1ObjectSync(dirs.commonDir, payload, repoFmt);
      writeLooseSha1ObjectSync(dirs.commonDir, commitPayload, repoFmt);
      removeDroppedFilesSync(canonicalCwd, headFlat, outcome.flat);
      if (!writeLooseTreeFilesAndIndexSync(canonicalCwd, objectsDirs, outcome.flat, join(dirs.gitDir, 'index'), repoFmt)) return undefined;
      mkdirSync(dirname(refFile), { recursive: true });
      writeFileSync(refFile, `${commitSha}\n`);
      return quiet ? '' : 'Merge made by the \'ort\' strategy.\n';
    } catch {
      return undefined;
    }
  }

  if (sub === 'cherry-pick') {
    let quiet = false;
    let pickArg: string | undefined;
    for (let i = 1; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) return undefined;
      if (arg === '-q' || arg === '--quiet') quiet = true;
      else if (!arg.startsWith('-') && pickArg === undefined) pickArg = arg;
      else return undefined;
    }
    if (pickArg === undefined) return undefined;
    const dirs = resolveLocalGitDirsSync(cwd);
    if (dirs === undefined || hasPackedRefsTurnSync(dirs.commonDir)) return undefined;
    if (statSync(join(dirs.gitDir, 'index.lock'), { throwIfNoEntry: false }) !== undefined) return undefined;
    let canonicalCwd: string;
    try { canonicalCwd = realpathSync(cwd); } catch { return undefined; }
    let localCfg = '';
    try { localCfg = readFileSync(join(dirs.commonDir, 'config'), 'utf8'); } catch { return undefined; }
    const repoFmt = detectRepoObjectFormatSync(dirs.commonDir);
    if (repoFmt !== 'sha1' || localCfg === '' || !/^\s*bare\s*=\s*false\s*$/im.test(localCfg)) return undefined;
    const parsedLocal = parsePlainLocalCommitConfig(localCfg);
    if (parsedLocal === undefined) return undefined;
    if (!inline.inlineGpgFalse && ((parsedLocal.gpgSign !== undefined && parsedLocal.gpgSign !== 'false') || inspectGlobalHooksOrGpgSync(env).hasGpgSign)) return undefined;
    const headSha = tryResolveLooseCommitSync(canonicalCwd, 'HEAD');
    const pickSha = tryResolveLooseCommitSync(canonicalCwd, pickArg);
    const objectsDirs = resolveObjectsDirs(dirs.commonDir);
    if (headSha === undefined || pickSha === undefined || objectsDirs === undefined) return undefined;
    if (isCleanWorktreeAtHeadSync(canonicalCwd, dirs, headSha, env) === undefined) return undefined;
    const parents = readLooseCommitParentsInDirs(objectsDirs, pickSha);
    if (parents?.length !== 1 || parents[0] === undefined) return undefined;
    let headRaw = '';
    try { headRaw = readFileSync(join(dirs.gitDir, 'HEAD'), 'utf8').replace(/\r?\n$/, ''); } catch { return undefined; }
    if (!headRaw.startsWith('ref: refs/heads/')) return undefined;
    const refFile = join(dirs.commonDir, headRaw.slice('ref: '.length));
    const committerName = env.GIT_COMMITTER_NAME ?? inline.inlineName ?? parsedLocal.userName;
    const committerEmail = env.GIT_COMMITTER_EMAIL ?? inline.inlineEmail ?? parsedLocal.userEmail;
    if (!committerName || !committerEmail || /[\r\n<>]/.test(committerName) || /[\r\n<>]/.test(committerEmail)) return undefined;
    const commitRaw = tryReadLooseObjectFromDirs(objectsDirs, pickSha);
    if (commitRaw === undefined) return undefined;
    const nul = commitRaw.indexOf(0);
    const commitStr = nul > 0 ? commitRaw.subarray(nul + 1).toString('utf8') : '';
    const sepPos = commitStr.indexOf('\n\n');
    const authorLine = commitStr.slice(0, Math.max(0, sepPos)).split('\n').find((l) => l.startsWith('author '));
    const msg = sepPos >= 0 ? commitStr.slice(sepPos + 2) : '';
    if (!authorLine || !msg) return undefined;
    const pending = new Map<string, Buffer>();
    const outcome = tryMergeTwoLooseFlatTreesSync(objectsDirs, 'sha1', headSha, pickSha, pending, parents[0]);
    if (outcome === undefined) return undefined;
    const headTreeSha = readLooseCommitTreeInDirs(objectsDirs, headSha);
    const headFlat = headTreeSha === undefined ? undefined : flattenLooseGeneralTreeSync(objectsDirs, headTreeSha, 'sha1');
    if (headFlat === undefined) return undefined;
    const ts = Math.floor(Date.now() / 1000);
    const commitBody = Buffer.from(
      `tree ${outcome.treeSha}\nparent ${headSha}\n${authorLine}\ncommitter ${committerName} <${committerEmail}> ${ts} +0000\n\n${msg}`,
      'utf8',
    );
    const commitPayload = Buffer.concat([Buffer.from(`commit ${commitBody.length}\0`, 'latin1'), commitBody]);
    const commitSha = createHash('sha1').update(commitPayload).digest('hex');
    try {
      if (!canUpdateLooseFiles(canonicalCwd, objectsDirs, headFlat.keys(), outcome.flat, pending)) return undefined;
      for (const payload of pending.values()) writeLooseSha1ObjectSync(dirs.commonDir, payload, 'sha1');
      writeLooseSha1ObjectSync(dirs.commonDir, commitPayload, 'sha1');
      removeDroppedFilesSync(canonicalCwd, headFlat, outcome.flat);
      if (!writeLooseTreeFilesAndIndexSync(canonicalCwd, objectsDirs, outcome.flat, join(dirs.gitDir, 'index'), 'sha1')) return undefined;
      mkdirSync(dirname(refFile), { recursive: true });
      writeFileSync(refFile, `${commitSha}\n`);
      return quiet ? '' : `[detached ${commitSha.slice(0, 7)}] ${msg.split('\n')[0] ?? ''}\n`;
    } catch {
      return undefined;
    }
  }

  if (sub === 'rm' && rest.length >= 2) {
    let quiet = false;
    let force = false;
    let recursive = false;
    let afterDashDash = false;
    const relPaths: string[] = [];
    for (let i = 1; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) return undefined;
      if (afterDashDash) {
        relPaths.push(arg);
        continue;
      }
      if (arg === '--') { afterDashDash = true; continue; }
      if (arg === '-q' || arg === '--quiet') { quiet = true; continue; }
      if (arg === '-f' || arg === '--force') { force = true; continue; }
      if (arg === '-r') { recursive = true; continue; }
      if (arg === '-qf' || arg === '-fq') { quiet = true; force = true; continue; }
      if (arg === '-rf' || arg === '-fr') { recursive = true; force = true; continue; }
      if (arg === '-rq' || arg === '-qr') { recursive = true; quiet = true; continue; }
      if (arg.startsWith('-')) return undefined;
      relPaths.push(arg.endsWith('/') && arg.length > 1 ? arg.slice(0, -1) : arg);
    }
    if (
      relPaths.length < 1 || relPaths.length > 8
      || relPaths.some((f) => f.startsWith('/') || f.endsWith('/') || /[\0\r\n*?[\\:]/.test(f)
        || f.split('/').some((seg) => seg === '' || seg === '.' || seg === '..' || seg === '.git'))
    ) return undefined;
    const dirs = resolveLocalGitDirsSync(cwd);
    if (dirs === undefined || statSync(join(dirs.gitDir, 'index.lock'), { throwIfNoEntry: false }) !== undefined) return undefined;
    let canonicalCwd: string;
    try { canonicalCwd = realpathSync(cwd); } catch { return undefined; }
    const isRoot = dirs.gitDir === dirs.commonDir
      ? basename(dirs.commonDir) === '.git' && dirname(dirs.commonDir) === canonicalCwd
      : lstatSync(join(canonicalCwd, '.git'), { throwIfNoEntry: false })?.isFile() === true;
    if (!isRoot) return undefined;
    const repoFmt = detectRepoObjectFormatSync(dirs.commonDir);
    const objectsDirs = resolveObjectsDirs(dirs.commonDir);
    const indexPath = join(dirs.gitDir, 'index');
    if (repoFmt === undefined || objectsDirs === undefined) return undefined;
    let existing: GeneralIndexEntry[] | undefined;
    try { existing = parseGeneralDircV2Index(readFileSync(indexPath), repoFmt); } catch { return undefined; }
    if (existing === undefined || existing.some((e) => e.stage !== 0)) return undefined;
    const targetEntries: GeneralIndexEntry[] = [];
    const seenPaths = new Set<string>();
    for (const relPath of relPaths) {
      const matched = existing.filter((e) => e.path === relPath || (recursive && e.path.startsWith(`${relPath}/`)));
      if (matched.length === 0) return undefined;
      for (const m of matched) {
        if (!seenPaths.has(m.path)) {
          seenPaths.add(m.path);
          targetEntries.push(m);
        }
      }
    }
    if (targetEntries.length > 64) return undefined;
    let headFlat: ReadonlyMap<string, DiskFileEntry> | undefined;
    if (!force) {
      const headSha = tryResolveLooseCommitSync(canonicalCwd, 'HEAD');
      const headTree = headSha === undefined ? undefined : readLooseCommitTreeInDirs(objectsDirs, headSha);
      headFlat = headTree === undefined ? undefined : flattenLooseGeneralTreeSync(objectsDirs, headTree, repoFmt);
      if (headFlat === undefined) return undefined;
    }
    for (const idxEntry of targetEntries) {
      if (!force) {
        const headEntry = headFlat?.get(idxEntry.path);
        const full = join(canonicalCwd, idxEntry.path);
        const st = lstatSync(full, { throwIfNoEntry: false });
        if (st !== undefined) {
          const hashed = hashDiskItemSync(full, repoFmt, idxEntry.mode, st);
          if (hashed === undefined || hashed.mode !== idxEntry.mode || !hashed.oid.equals(idxEntry.oid)) return undefined;
          if (headEntry !== undefined && (headEntry.mode !== idxEntry.mode || !headEntry.oid.equals(idxEntry.oid))) return undefined;
        }
      }
    }
    const nextIdx = existing.filter((e) => !seenPaths.has(e.path));
    try {
      for (const idxEntry of targetEntries) {
        const full = join(canonicalCwd, idxEntry.path);
        if (lstatSync(full, { throwIfNoEntry: false }) !== undefined) unlinkSync(full);
        removeEmptyParentsSync(canonicalCwd, idxEntry.path);
      }
      if (!writeGeneralDircV2Index(indexPath, nextIdx, repoFmt, canonicalCwd)) return undefined;
      return quiet ? '' : targetEntries.map((e) => `rm '${e.path}'\n`).join('');
    } catch {
      return undefined;
    }
  }

  if (sub === 'clean' && rest.length >= 2) {
    let force = false;
    let removeDirs = false;
    let quiet = false;
    for (let i = 1; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined || !arg.startsWith('-') || arg === '-' || arg.startsWith('--')) return undefined;
      for (const ch of arg.slice(1)) {
        if (ch === 'f') force = true;
        else if (ch === 'd') removeDirs = true;
        else if (ch === 'q') quiet = true;
        else return undefined;
      }
    }
    if (!force || !removeDirs) return undefined;
    const dirs = resolveLocalGitDirsSync(cwd);
    if (dirs === undefined || statSync(join(dirs.gitDir, 'index.lock'), { throwIfNoEntry: false }) !== undefined) return undefined;
    let canonicalCwd: string;
    try { canonicalCwd = realpathSync(cwd); } catch { return undefined; }
    const isRoot = dirs.gitDir === dirs.commonDir
      ? basename(dirs.commonDir) === '.git' && dirname(dirs.commonDir) === canonicalCwd
      : lstatSync(join(canonicalCwd, '.git'), { throwIfNoEntry: false })?.isFile() === true;
    if (!isRoot) return undefined;
    const safety = inspectWorktreeConfigSafetySync(dirs, env);
    if (!safety.safeForCleanCheck || !safety.safeForUntrackedList) return undefined;
    try {
      const localCfg = readFileSync(join(dirs.commonDir, 'config'), 'utf8');
      if (/\[include|excludesfile|worktreeConfig|\bworktree\s*=/i.test(localCfg)) return undefined;
    } catch {
      return undefined;
    }
    if (statSync(join(canonicalCwd, '.gitignore'), { throwIfNoEntry: false }) !== undefined) return undefined;
    const repoFmt = detectRepoObjectFormatSync(dirs.commonDir);
    if (repoFmt === undefined) return undefined;
    const indexPath = join(dirs.gitDir, 'index');
    let existing: GeneralIndexEntry[] = [];
    if (statSync(indexPath, { throwIfNoEntry: false })?.isFile()) {
      let parsed: GeneralIndexEntry[] | undefined;
      try { parsed = parseGeneralDircV2Index(readFileSync(indexPath), repoFmt); } catch { return undefined; }
      if (parsed === undefined) return undefined;
      existing = parsed;
    }
    if (existing.some((e) => e.mode === 0o160000)) return undefined;
    const trackedFiles = new Set(existing.map((e) => e.path));
    const trackedDirs = new Set<string>();
    for (const p of trackedFiles) {
      let d = dirname(p);
      while (d !== '.' && d !== '') {
        trackedDirs.add(d);
        d = dirname(d);
      }
    }
    const containsNestedGit = (dirPath: string): boolean => {
      for (const name of readdirSync(dirPath)) {
        if (name === '.git' || name === '.gitignore') return true;
        const full = join(dirPath, name);
        const st = lstatSync(full, { throwIfNoEntry: false });
        if (st?.isDirectory() && containsNestedGit(full)) return true;
      }
      return false;
    };
    const removals: (() => void)[] = [];
    const removedLines: string[] = [];
    const walkClean = (dirPath: string, prefix: string, rootLevel: boolean): boolean => {
      for (const name of readdirSync(dirPath)) {
        if (rootLevel && name === '.git') continue;
        if (name === '.gitignore') return false;
        const rel = prefix === '' ? name : `${prefix}/${name}`;
        const full = join(dirPath, name);
        const st = lstatSync(full, { throwIfNoEntry: false });
        if (st === undefined) continue;
        if (st.isDirectory()) {
          if (trackedDirs.has(rel)) {
            if (!walkClean(full, rel, false)) return false;
          } else {
            if (containsNestedGit(full)) return false;
            removals.push(() => rmSync(full, { recursive: true, force: true }));
            removedLines.push(`Removing ${rel}/\n`);
          }
        } else if (!trackedFiles.has(rel)) {
          removals.push(() => unlinkSync(full));
          removedLines.push(`Removing ${rel}\n`);
        }
      }
      return true;
    };
    try {
      if (!walkClean(canonicalCwd, '', true)) return undefined;
      for (const remove of removals) remove();
      return quiet ? '' : removedLines.join('');
    } catch {
      return undefined;
    }
  }

  if (sub === 'commit-tree' && !env.GIT_AUTHOR_DATE && !env.GIT_COMMITTER_DATE) {
    let treeArg: string | undefined;
    const parents: string[] = [];
    let msg: string | undefined;
    for (let i = 1; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) return undefined;
      if (arg === '-p') {
        const p = rest[++i];
        if (p === undefined) return undefined;
        parents.push(p);
      } else if (arg === '-m') {
        if (msg !== undefined) return undefined;
        msg = rest[++i];
      } else if (!arg.startsWith('-') && treeArg === undefined) {
        treeArg = arg;
      } else {
        return undefined;
      }
    }
    if (!treeArg || msg === undefined || /[\0\r]/.test(msg)) return undefined;
    const dirs = resolveLocalGitDirsSync(cwd);
    if (dirs === undefined) return undefined;
    let localCfg = '';
    try { localCfg = readFileSync(join(dirs.commonDir, 'config'), 'utf8'); } catch { return undefined; }
    const repoFmt = detectRepoObjectFormatSync(dirs.commonDir);
    const objectsDirs = resolveObjectsDirs(dirs.commonDir);
    const parsedLocal = localCfg === '' ? undefined : parsePlainLocalCommitConfig(localCfg);
    if (repoFmt === undefined || objectsDirs === undefined || parsedLocal === undefined) return undefined;
    if (!inline.inlineGpgFalse && ((parsedLocal.gpgSign !== undefined && parsedLocal.gpgSign !== 'false') || inspectGlobalHooksOrGpgSync(env).hasGpgSign)) return undefined;
    let treeSha: string | undefined;
    if (treeArg.endsWith('^{tree}')) {
      const cSha = tryResolveLooseCommitSync(cwd, treeArg.slice(0, -'^{tree}'.length));
      treeSha = cSha === undefined ? undefined : readLooseCommitTreeInDirs(objectsDirs, cSha);
    } else if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(treeArg)) {
      const raw = tryReadLooseObjectFromDirs(objectsDirs, treeArg, 262_144);
      if (raw !== undefined && raw.subarray(0, 5).toString('latin1') === 'tree ') treeSha = treeArg;
    }
    if (treeSha === undefined) return undefined;
    const resolvedParents: string[] = [];
    for (const p of parents) {
      const pSha = tryResolveLooseCommitSync(cwd, p);
      if (pSha === undefined) return undefined;
      resolvedParents.push(pSha);
    }
    const authorName = env.GIT_AUTHOR_NAME ?? inline.inlineName ?? parsedLocal.userName;
    const authorEmail = env.GIT_AUTHOR_EMAIL ?? inline.inlineEmail ?? parsedLocal.userEmail;
    const committerName = env.GIT_COMMITTER_NAME ?? inline.inlineName ?? parsedLocal.userName;
    const committerEmail = env.GIT_COMMITTER_EMAIL ?? inline.inlineEmail ?? parsedLocal.userEmail;
    if (
      !authorName || !authorEmail || !committerName || !committerEmail
      || [authorName, authorEmail, committerName, committerEmail].some((v) => /[\r\n<>]/.test(v))
    ) return undefined;
    const ts = Math.floor(Date.now() / 1000);
    const parentLines = resolvedParents.map((p) => `parent ${p}\n`).join('');
    const commitMsg = msg.endsWith('\n') ? msg : `${msg}\n`;
    const commitBody = Buffer.from(
      `tree ${treeSha}\n${parentLines}author ${authorName} <${authorEmail}> ${ts} +0000\ncommitter ${committerName} <${committerEmail}> ${ts} +0000\n\n${commitMsg}`,
      'utf8',
    );
    const commitPayload = Buffer.concat([Buffer.from(`commit ${commitBody.length}\0`, 'latin1'), commitBody]);
    const commitSha = createHash(repoFmt).update(commitPayload).digest('hex');
    try {
      writeLooseSha1ObjectSync(dirs.commonDir, commitPayload, repoFmt);
      return `${commitSha}\n`;
    } catch {
      return undefined;
    }
  }

  if (sub === 'reset') {
    let hard = false;
    let quiet = false;
    let targetArg: string | undefined;
    for (let i = 1; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) return undefined;
      if (arg === '--hard') hard = true;
      else if (arg === '-q' || arg === '--quiet') quiet = true;
      else if (!arg.startsWith('-') && targetArg === undefined) targetArg = arg;
      else return undefined;
    }
    if (!hard) return undefined;
    const dirs = resolveLocalGitDirsSync(cwd);
    if (dirs === undefined || hasPackedRefsTurnSync(dirs.commonDir)) return undefined;
    if (statSync(join(dirs.gitDir, 'index.lock'), { throwIfNoEntry: false }) !== undefined) return undefined;
    let canonicalCwd: string;
    try { canonicalCwd = realpathSync(cwd); } catch { return undefined; }
    const isRoot = dirs.gitDir === dirs.commonDir
      ? basename(dirs.commonDir) === '.git' && dirname(dirs.commonDir) === canonicalCwd
      : lstatSync(join(canonicalCwd, '.git'), { throwIfNoEntry: false })?.isFile() === true;
    if (!isRoot) return undefined;
    let localCfg = '';
    try { localCfg = readFileSync(join(dirs.commonDir, 'config'), 'utf8'); } catch { return undefined; }
    const repoFmt = detectRepoObjectFormatSync(dirs.commonDir);
    const objectsDirs = resolveObjectsDirs(dirs.commonDir);
    if (
      repoFmt === undefined || objectsDirs === undefined || localCfg === ''
      || !/^\s*bare\s*=\s*false\s*$/im.test(localCfg) || unsafeLocalTreeConfig.test(localCfg)
    ) return undefined;
    let resolvedTarget: string | undefined;
    const rawRef = targetArg ?? 'HEAD';
    const tildeMatch = /^([^~^]+)~(\d+)$/.exec(rawRef);
    if (tildeMatch?.[1] !== undefined && tildeMatch[2] !== undefined) {
      if (hasShallowTurnSync(dirs.commonDir) || statSync(join(dirs.commonDir, 'info', 'grafts'), { throwIfNoEntry: false }) !== undefined) {
        return undefined;
      }
      let walkSha = tryResolveLooseCommitSync(canonicalCwd, tildeMatch[1]);
      const steps = Number(tildeMatch[2]);
      if (walkSha === undefined || !Number.isInteger(steps) || steps > 32) return undefined;
      for (let s = 0; s < steps; s++) {
        const ps: readonly string[] | undefined = walkSha === undefined ? undefined : readLooseCommitParentsInDirs(objectsDirs, walkSha);
        walkSha = ps?.[0];
        if (walkSha === undefined) return undefined;
      }
      resolvedTarget = walkSha;
    } else {
      resolvedTarget = tryResolveLooseCommitSync(canonicalCwd, rawRef);
    }
    const currentHeadSha = tryResolveLooseCommitSync(canonicalCwd, 'HEAD');
    if (resolvedTarget === undefined || currentHeadSha === undefined) return undefined;
    if (targetArg !== undefined) {
      try {
        if (lstatSync(join(canonicalCwd, targetArg), { throwIfNoEntry: false }) !== undefined) return undefined;
      } catch (error) {
        if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOTDIR') return undefined;
      }
    }
    const currentTree = readLooseCommitTreeInDirs(objectsDirs, currentHeadSha);
    const targetTree = readLooseCommitTreeInDirs(objectsDirs, resolvedTarget);
    if (currentTree === undefined || targetTree === undefined) return undefined;
    const currentFlat = flattenLooseGeneralTreeSync(objectsDirs, currentTree, repoFmt);
    const targetFlat = flattenLooseGeneralTreeSync(objectsDirs, targetTree, repoFmt);
    if (
      currentFlat === undefined || targetFlat === undefined
      || [...targetFlat.values()].some((e) => e.mode !== 0o100644 && e.mode !== 0o100755)
      || needsWindowsAttributes(dirs, canonicalCwd, [...targetFlat.keys()])
    ) return undefined;
    const indexPath = join(dirs.gitDir, 'index');
    let existingIdx: GeneralIndexEntry[] = [];
    if (statSync(indexPath, { throwIfNoEntry: false })?.isFile()) {
      let parsed: GeneralIndexEntry[] | undefined;
      try { parsed = parseGeneralDircV2Index(readFileSync(indexPath), repoFmt); } catch { return undefined; }
      if (parsed === undefined || parsed.some((e) => e.stage !== 0)) return undefined;
      existingIdx = parsed;
    }
    let headRaw = '';
    try { headRaw = readFileSync(join(dirs.gitDir, 'HEAD'), 'utf8').replace(/\r?\n$/, ''); } catch { return undefined; }
    const targetRefPath = headRaw.startsWith('ref: refs/heads/')
      ? join(dirs.commonDir, headRaw.slice('ref: '.length))
      : join(dirs.gitDir, 'HEAD');
    if (statSync(`${targetRefPath}.lock`, { throwIfNoEntry: false }) !== undefined) return undefined;
    try {
      const candidatesToDelete = new Set<string>([...currentFlat.keys(), ...existingIdx.map((e) => e.path)]);
      if (!canUpdateLooseFiles(canonicalCwd, objectsDirs, candidatesToDelete, targetFlat)) return undefined;
      for (const oldPath of candidatesToDelete) {
        if (!targetFlat.has(oldPath)) {
          const full = join(canonicalCwd, oldPath);
          const st = lstatSync(full, { throwIfNoEntry: false });
          if (st !== undefined && !st.isDirectory()) {
            unlinkSync(full);
            removeEmptyParentsSync(canonicalCwd, oldPath);
          }
        }
      }
      if (!writeLooseTreeFilesAndIndexSync(canonicalCwd, objectsDirs, targetFlat, indexPath, repoFmt)) return undefined;
      if (statSync(join(dirs.gitDir, 'MERGE_HEAD'), { throwIfNoEntry: false }) !== undefined) {
        unlinkSync(join(dirs.gitDir, 'MERGE_HEAD'));
      }
      mkdirSync(dirname(targetRefPath), { recursive: true });
      writeFileSync(targetRefPath, `${resolvedTarget}\n`);
      return quiet ? '' : `HEAD is now at ${resolvedTarget.slice(0, 7)}\n`;
    } catch {
      return undefined;
    }
  }

  if (sub === 'rebase') {
    let quiet = false;
    let upstreamArg: string | undefined;
    for (let i = 1; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) return undefined;
      if (arg === '-q' || arg === '--quiet') quiet = true;
      else if (!arg.startsWith('-') && upstreamArg === undefined) upstreamArg = arg;
      else return undefined;
    }
    if (upstreamArg === undefined) return undefined;
    const dirs = resolveLocalGitDirsSync(cwd);
    if (dirs === undefined || hasPackedRefsTurnSync(dirs.commonDir)) return undefined;
    if (statSync(join(dirs.gitDir, 'index.lock'), { throwIfNoEntry: false }) !== undefined) return undefined;
    let canonicalCwd: string;
    try { canonicalCwd = realpathSync(cwd); } catch { return undefined; }
    let localCfg = '';
    try { localCfg = readFileSync(join(dirs.commonDir, 'config'), 'utf8'); } catch { return undefined; }
    const repoFmt = detectRepoObjectFormatSync(dirs.commonDir);
    if (repoFmt !== 'sha1' || localCfg === '' || !/^\s*bare\s*=\s*false\s*$/im.test(localCfg)) return undefined;
    const parsedLocal = parsePlainLocalCommitConfig(localCfg);
    if (parsedLocal === undefined) return undefined;
    if (!inline.inlineGpgFalse && ((parsedLocal.gpgSign !== undefined && parsedLocal.gpgSign !== 'false') || inspectGlobalHooksOrGpgSync(env).hasGpgSign)) return undefined;
    const headSha = tryResolveLooseCommitSync(canonicalCwd, 'HEAD');
    const upstreamSha = tryResolveLooseCommitSync(canonicalCwd, upstreamArg);
    const objectsDirs = resolveObjectsDirs(dirs.commonDir);
    if (headSha === undefined || upstreamSha === undefined || objectsDirs === undefined) return undefined;
    if (isCleanWorktreeAtHeadSync(canonicalCwd, dirs, headSha, env) === undefined) return undefined;
    const bases = findAllLooseMergeBasesInDirsSync(objectsDirs, upstreamSha, headSha);
    if (bases?.length !== 1 || bases[0] === undefined) return undefined;
    const mergeBase = bases[0];
    if (mergeBase === upstreamSha) return quiet ? '' : 'Current branch is up to date.\n';
    let headRaw = '';
    try { headRaw = readFileSync(join(dirs.gitDir, 'HEAD'), 'utf8').replace(/\r?\n$/, ''); } catch { return undefined; }
    if (!headRaw.startsWith('ref: refs/heads/')) return undefined;
    const refFile = join(dirs.commonDir, headRaw.slice('ref: '.length));
    const committerName = env.GIT_COMMITTER_NAME ?? inline.inlineName ?? parsedLocal.userName;
    const committerEmail = env.GIT_COMMITTER_EMAIL ?? inline.inlineEmail ?? parsedLocal.userEmail;
    if (!committerName || !committerEmail) return undefined;

    const toReplay: { readonly sha: string; readonly parentSha: string }[] = [];
    let walk = headSha;
    while (walk !== mergeBase) {
      if (toReplay.length >= 16) return undefined;
      const ps = readLooseCommitParentsInDirs(objectsDirs, walk);
      if (ps?.length !== 1 || ps[0] === undefined) return undefined;
      toReplay.push({ sha: walk, parentSha: ps[0] });
      walk = ps[0];
    }
    toReplay.reverse();

    const headTreeSha = readLooseCommitTreeInDirs(objectsDirs, headSha);
    const headFlat = headTreeSha === undefined ? undefined : flattenLooseGeneralTreeSync(objectsDirs, headTreeSha, 'sha1');
    const upTreeSha = readLooseCommitTreeInDirs(objectsDirs, upstreamSha);
    const upFlat = upTreeSha === undefined ? undefined : flattenLooseGeneralTreeSync(objectsDirs, upTreeSha, 'sha1');
    if (headFlat === undefined || upFlat === undefined) return undefined;
    if ([...upFlat.values()].some((e) => e.mode !== 0o100644 && e.mode !== 0o100755)) return undefined;
    let finalFlat: ReadonlyMap<string, DiskFileEntry> = upFlat;
    const pending = new Map<string, Buffer>();

    const ts = Math.floor(Date.now() / 1000);
    let curParentSha = upstreamSha;
    let replayedTreeSha: string | undefined;
    for (const step of toReplay) {
      if (replayedTreeSha !== undefined && flattenLooseGeneralTreeSync(objectsDirs, replayedTreeSha, 'sha1', pending) === undefined) return undefined;
      const commitRaw = tryReadLooseObjectFromDirs(objectsDirs, step.sha);
      if (commitRaw === undefined) return undefined;
      const nul = commitRaw.indexOf(0);
      const commitStr = nul > 0 ? commitRaw.subarray(nul + 1).toString('utf8') : '';
      const sepPos = commitStr.indexOf('\n\n');
      const authorLine = commitStr.slice(0, Math.max(0, sepPos)).split('\n').find((l) => l.startsWith('author '));
      const msg = sepPos >= 0 ? commitStr.slice(sepPos + 2) : '';
      if (!authorLine || !msg) return undefined;
      const outcome = tryMergeTwoLooseFlatTreesSync(objectsDirs, 'sha1', curParentSha, step.sha, pending, step.parentSha, finalFlat);
      if (outcome === undefined) return undefined;
      finalFlat = outcome.flat;
      replayedTreeSha = outcome.treeSha;
      let nextSha = step.sha;
      for (let bump = 0; bump < 2; bump++) {
        const commitBody = Buffer.from(
          `tree ${outcome.treeSha}\nparent ${curParentSha}\n${authorLine}\ncommitter ${committerName} <${committerEmail}> ${ts + bump} +0000\n\n${msg}`,
          'utf8',
        );
        const commitPayload = Buffer.concat([Buffer.from(`commit ${commitBody.length}\0`, 'latin1'), commitBody]);
        const candidateSha = createHash('sha1').update(commitPayload).digest('hex');
        if (candidateSha !== step.sha) {
          pending.set(candidateSha, commitPayload);
          nextSha = candidateSha;
          break;
        }
      }
      curParentSha = nextSha;
    }

    try {
      if (!canUpdateLooseFiles(canonicalCwd, objectsDirs, headFlat.keys(), finalFlat, pending)) return undefined;
      for (const payload of pending.values()) writeLooseSha1ObjectSync(dirs.commonDir, payload, 'sha1');
      removeDroppedFilesSync(canonicalCwd, headFlat, finalFlat);
      if (!writeLooseTreeFilesAndIndexSync(canonicalCwd, objectsDirs, finalFlat, join(dirs.gitDir, 'index'), 'sha1')) return undefined;
      writeFileSync(refFile, `${curParentSha}\n`);
      return '';
    } catch {
      return undefined;
    }
  }

  if (sub === 'write-tree' && rest.length === 1) {
    const dirs = resolveLocalGitDirsSync(cwd);
    if (dirs === undefined || statSync(join(dirs.gitDir, 'index.lock'), { throwIfNoEntry: false }) !== undefined) return undefined;
    const repoFmt = detectRepoObjectFormatSync(dirs.commonDir);
    if (repoFmt === undefined) return undefined;
    const indexPath = join(dirs.gitDir, 'index');
    let entries: GeneralIndexEntry[] = [];
    if (statSync(indexPath, { throwIfNoEntry: false })?.isFile()) {
      let parsed: GeneralIndexEntry[] | undefined;
      try { parsed = parseGeneralDircV2Index(readFileSync(indexPath), repoFmt); } catch { return undefined; }
      if (parsed === undefined) return undefined;
      entries = parsed;
    }
    const payloads: Buffer[] = [];
    const rootOid = buildGeneralTreePayloadsSync(entries, repoFmt, payloads);
    if (rootOid === undefined) return undefined;
    try {
      for (const payload of payloads) writeLooseSha1ObjectSync(dirs.commonDir, payload, repoFmt);
      return `${rootOid.toString('hex')}\n`;
    } catch {
      return undefined;
    }
  }

  if (sub === 'log' || sub === 'rev-list') {
    let limitOne = false;
    let wantParentsOnly = false;
    let wantCommitAndParents = false;
    let revArg: string | undefined;
    let okArgs = true;
    for (let i = 1; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) { okArgs = false; break; }
      if (arg === '-1') limitOne = true;
      else if (arg === '-n' && rest[i + 1] === '1') { limitOne = true; i += 1; }
      else if (sub === 'log' && (arg === '--format=%P' || arg === '--pretty=format:%P')) wantParentsOnly = true;
      else if (sub === 'rev-list' && arg === '--parents') wantCommitAndParents = true;
      else if (!arg.startsWith('-') && revArg === undefined) revArg = arg;
      else { okArgs = false; break; }
    }
    if (okArgs && limitOne && (wantParentsOnly || (wantCommitAndParents && revArg !== undefined))) {
      const dirs = resolveLocalGitDirsSync(cwd);
      if (
        dirs !== undefined
        && !hasShallowTurnSync(dirs.commonDir)
        && !hasReplaceRefsSync(dirs.commonDir)
        && statSync(join(dirs.commonDir, 'info', 'grafts'), { throwIfNoEntry: false }) === undefined
      ) {
        const objectsDirs = resolveObjectsDirs(dirs.commonDir);
        const sha = tryResolveLooseCommitSync(cwd, revArg ?? 'HEAD');
        const parents = sha !== undefined && objectsDirs !== undefined ? readLooseCommitParentsInDirs(objectsDirs, sha) : undefined;
        if (sha !== undefined && parents !== undefined) {
          return wantParentsOnly ? `${parents.join(' ')}\n` : `${[sha, ...parents].join(' ')}\n`;
        }
      }
    }
  }

  if (sub === 'ls-tree' && rest.length === 3 && rest[1] === '--name-only' && rest[2] !== undefined && !rest[2].startsWith('-')) {
    const dirs = resolveLocalGitDirsSync(cwd);
    const repoFmt = dirs === undefined ? undefined : detectRepoObjectFormatSync(dirs.commonDir);
    const objectsDirs = dirs === undefined ? undefined : resolveObjectsDirs(dirs.commonDir);
    if (repoFmt !== undefined && objectsDirs !== undefined) {
      const oidByteLen = repoFmt === 'sha256' ? 32 : 20;
      const targetArg = rest[2];
      let treeSha: string | undefined;
      const maybeCommit = tryResolveLooseCommitSync(cwd, targetArg);
      if (maybeCommit !== undefined) {
        treeSha = readLooseCommitTreeInDirs(objectsDirs, maybeCommit);
      } else if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(targetArg)) {
        treeSha = targetArg;
      }
      const raw = treeSha === undefined ? undefined : tryReadLooseObjectFromDirs(objectsDirs, treeSha, 262_144);
      if (raw !== undefined) {
        const nul = raw.indexOf(0);
        if (nul >= 5 && raw.subarray(0, 5).toString('latin1') === 'tree ') {
          const names: string[] = [];
          let offset = nul + 1;
          let cleanNames = true;
          while (offset < raw.length) {
            const sp = raw.indexOf(0x20, offset);
            const entryNul = sp < 0 ? -1 : raw.indexOf(0x00, sp + 1);
            if (entryNul < 0 || entryNul + 1 + oidByteLen > raw.length) { cleanNames = false; break; }
            const name = raw.subarray(sp + 1, entryNul).toString('utf8');
            if (name.includes('\ufffd') || /[\x00-\x1f\x7f"\\]/.test(name)) { cleanNames = false; break; }
            names.push(name);
            offset = entryNul + 1 + oidByteLen;
          }
          if (cleanNames && offset === raw.length) {
            return names.length === 0 ? '' : `${names.join('\n')}\n`;
          }
        }
      }
    }
  }

  return undefined;
}

export function tryCheckGitRefFormat(ref: string): boolean {
  if (ref === '' || ref === '@' || !ref.includes('/') || ref.includes('..') || ref.includes('@{') || ref.endsWith('.')) {
    return false;
  }
  for (let i = 0; i < ref.length; i++) {
    const code = ref.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return false;
    const ch = ref[i];
    if (ch === '~' || ch === '^' || ch === ':' || ch === '?' || ch === '*' || ch === '[' || ch === '\\') {
      return false;
    }
  }
  for (const part of ref.split('/')) {
    if (part === '' || part.startsWith('.') || part.endsWith('.lock')) {
      return false;
    }
  }
  return true;
}

export function tryQueryGitCommonDirSync(
  cwd: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): { readonly ok: true; readonly stdout: string } | { readonly ok: false } | undefined {
  if (
    args.length !== 3
    || args[0] !== 'rev-parse'
    || args[1] !== '--path-format=absolute'
    || args[2] !== '--git-common-dir'
  ) {
    return undefined;
  }
  if (
    env.GIT_DIR || env.GIT_WORK_TREE || env.GIT_COMMON_DIR
    || env.GIT_ALTERNATE_OBJECT_DIRECTORIES || env.GIT_NAMESPACE || env.GIT_REPLACE_REF_BASE
  ) {
    return undefined;
  }
  let startDir: string;
  try {
    startDir = realpathSync(cwd);
  } catch {
    return { ok: false };
  }
  const ceilings = new Set<string>();
  if (env.GIT_CEILING_DIRECTORIES) {
    for (const raw of env.GIT_CEILING_DIRECTORIES.split(delimiter)) {
      if (!raw) continue;
      try {
        ceilings.add(realpathSync(raw));
      } catch {
        ceilings.add(resolve(raw));
      }
    }
  }
  const inspectCandidateGitDir = (gitDir: string): string | undefined => {
    if (!statSync(join(gitDir, 'HEAD'), { throwIfNoEntry: false })?.isFile()) return undefined;
    let headText: string;
    try {
      headText = readFileSync(join(gitDir, 'HEAD'), 'utf8').replace(/\r?\n$/, '');
    } catch {
      return undefined;
    }
    const validHead = (headText.startsWith('ref: ') && headText.slice(5).trim().startsWith('refs/'))
      || /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(headText);
    if (!validHead) return undefined;
    let commonDir = gitDir;
    const commonFile = join(gitDir, 'commondir');
    if (lstatSync(commonFile, { throwIfNoEntry: false }) !== undefined) {
      if (!statSync(commonFile, { throwIfNoEntry: false })?.isFile()) return undefined;
      try {
        const rel = readFileSync(commonFile, 'utf8').replace(/\r?\n$/, '');
        if (!rel) return undefined;
        commonDir = resolve(gitDir, rel);
      } catch {
        return undefined;
      }
    }
    if (!statSync(join(commonDir, 'refs'), { throwIfNoEntry: false })?.isDirectory()) return undefined;
    const objDir = env.GIT_OBJECT_DIRECTORY
      ? resolve(startDir, env.GIT_OBJECT_DIRECTORY)
      : join(commonDir, 'objects');
    if (!statSync(objDir, { throwIfNoEntry: false })?.isDirectory()) return undefined;
    try {
      return realpathSync(commonDir);
    } catch {
      return undefined;
    }
  };

  let cur = startDir;
  for (;;) {
    const dotGit = join(cur, '.git');
    const dotSt = lstatSync(dotGit, { throwIfNoEntry: false });
    if (dotSt?.isDirectory()) {
      const common = inspectCandidateGitDir(dotGit);
      if (common !== undefined) return { ok: true, stdout: `${common}\n` };
    } else if (dotSt?.isFile()) {
      try {
        const raw = readFileSync(dotGit, 'utf8');
        if (raw.startsWith('gitdir: ')) {
          const target = resolve(cur, raw.slice('gitdir: '.length).replace(/\r?\n$/, ''));
          const common = inspectCandidateGitDir(target);
          if (common !== undefined) return { ok: true, stdout: `${common}\n` };
        }
      } catch {}
    }
    const bareCommon = inspectCandidateGitDir(cur);
    if (bareCommon !== undefined) return { ok: true, stdout: `${bareCommon}\n` };
    const parent = dirname(cur);
    if (parent === cur || ceilings.has(cur) || ceilings.has(parent)) {
      return { ok: false };
    }
    cur = parent;
  }
}

function collectLooseAncestorsSync(
  objectsDirs: readonly string[],
  startSha: string,
  maxVisits = 256,
): Map<string, readonly string[]> | undefined {
  const parentsBySha = new Map<string, readonly string[]>();
  const queue: string[] = [startSha];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (cur === undefined || parentsBySha.has(cur)) continue;
    if (parentsBySha.size >= maxVisits) return undefined;
    const parents = readLooseCommitParentsInDirs(objectsDirs, cur);
    if (parents === undefined) return undefined;
    parentsBySha.set(cur, parents);
    for (const p of parents) {
      if (!parentsBySha.has(p)) queue.push(p);
    }
  }
  return parentsBySha;
}

function findAllLooseMergeBasesInDirsSync(
  objectsDirs: readonly string[],
  shaA: string,
  shaB: string,
): readonly string[] | undefined {
  const ancA = collectLooseAncestorsSync(objectsDirs, shaA);
  if (ancA === undefined) return undefined;
  if (shaA === shaB) return [shaA];
  const ancB = collectLooseAncestorsSync(objectsDirs, shaB);
  if (ancB === undefined) return undefined;
  const common = [...ancA.keys()].filter((sha) => ancB.has(sha));
  if (common.length <= 1) return common;
  const commonSet = new Set(common);
  const dominated = new Set<string>();
  for (const c of common) {
    const stack = [...(ancA.get(c) ?? [])];
    while (stack.length > 0) {
      const p = stack.pop();
      if (p === undefined || dominated.has(p)) continue;
      if (commonSet.has(p)) dominated.add(p);
      for (const gp of ancA.get(p) ?? []) {
        if (!dominated.has(gp)) stack.push(gp);
      }
    }
  }
  return common.filter((c) => !dominated.has(c));
}

function classifySimpleRefSync(
  cwd: string,
  dirs: LocalGitDirs,
  ref: string,
): { readonly kind: 'resolved'; readonly sha: string } | { readonly kind: 'missing' } | undefined {
  if (!ref || ref.includes(':') || ref.includes('^') || ref.includes('~') || ref.includes('@{') || ref.includes('..')) {
    return undefined;
  }
  const commonState = getSyncTurnCommonDirState(dirs.commonDir);
  if (commonState.hasReplaceRefs || commonState.objectsDirs === undefined || commonState.objectFormat === undefined) {
    return undefined;
  }
  if (hasPackedRefsTurnSync(dirs.commonDir)) return undefined;
  const hexLen = commonState.objectFormat === 'sha256' ? 64 : 40;
  if (ref.length === hexLen && /^[0-9a-f]+$/.test(ref)) {
    if (isLooseCommitInDirs(commonState.objectsDirs, ref)) return { kind: 'resolved', sha: ref };
    return isLooseOnlyRepoFormat(dirs.commonDir, commonState.objectsDirs) !== undefined ? { kind: 'missing' } : undefined;
  }
  if (ref === 'HEAD') {
    const sha = tryResolveLooseCommitSync(cwd, 'HEAD');
    return sha !== undefined ? { kind: 'resolved', sha } : undefined;
  }
  if (ref.startsWith('refs/')) {
    if (statSync(join(dirs.commonDir, 'refs', ref), { throwIfNoEntry: false }) !== undefined) return undefined;
    const refFile = join(dirs.commonDir, ref);
    if (!statSync(refFile, { throwIfNoEntry: false })?.isFile()) return { kind: 'missing' };
    const sha = tryResolveLooseCommitSync(cwd, ref);
    return sha !== undefined ? { kind: 'resolved', sha } : undefined;
  }
  if (!/^[A-Za-z0-9._/-]+$/.test(ref)) return undefined;
  const candidates = [
    join(dirs.commonDir, ref),
    join(dirs.commonDir, 'refs', ref),
    join(dirs.commonDir, 'refs', 'tags', ref),
    join(dirs.commonDir, 'refs', 'heads', ref),
    join(dirs.commonDir, 'refs', 'remotes', ref),
    join(dirs.commonDir, 'refs', 'remotes', ref, 'HEAD'),
  ];
  let hits = 0;
  for (const c of candidates) {
    if (statSync(c, { throwIfNoEntry: false })?.isFile()) hits += 1;
  }
  if (hits > 1) return undefined;
  if (hits === 0) {
    return !/^[0-9a-f]{4,64}$/.test(ref) ? { kind: 'missing' } : undefined;
  }
  const sha = tryResolveLooseCommitSync(cwd, ref);
  return sha !== undefined ? { kind: 'resolved', sha } : undefined;
}

function tryExecMergeBaseSync(
  cwd: string,
  mbArgs: readonly string[],
): { readonly exitCode: number; readonly stdout: string; readonly stderr: string } | undefined {
  let isAncestorMode = false;
  let allMode = false;
  const positional: string[] = [];
  let afterEndOfOptions = false;
  for (const arg of mbArgs) {
    if (!afterEndOfOptions && arg === '--end-of-options') { afterEndOfOptions = true; continue; }
    if (!afterEndOfOptions && arg === '--is-ancestor') { isAncestorMode = true; continue; }
    if (!afterEndOfOptions && arg === '--all') { allMode = true; continue; }
    if (!afterEndOfOptions && arg.startsWith('-')) return undefined;
    positional.push(arg);
  }
  if (positional.length !== 2 || (isAncestorMode && allMode)) return undefined;
  const refA = positional[0];
  const refB = positional[1];
  if (refA === undefined || refB === undefined) return undefined;
  const dirs = resolveLocalGitDirsSync(cwd);
  if (dirs === undefined) return undefined;
  const commonState = getSyncTurnCommonDirState(dirs.commonDir);
  if (commonState.hasReplaceRefs || commonState.objectsDirs === undefined) return undefined;
  if (commonState.hasInfoDir && statSync(join(dirs.commonDir, 'info', 'grafts'), { throwIfNoEntry: false }) !== undefined) return undefined;
  if (hasShallowTurnSync(dirs.commonDir)) return undefined;

  const resA = classifySimpleRefSync(cwd, dirs, refA);
  if (resA === undefined) return undefined;
  if (resA.kind === 'missing') {
    return { exitCode: 128, stdout: '', stderr: `fatal: Not a valid object name ${refA}\n` };
  }
  const resB = classifySimpleRefSync(cwd, dirs, refB);
  if (resB === undefined) return undefined;
  if (resB.kind === 'missing') {
    return { exitCode: 128, stdout: '', stderr: `fatal: Not a valid object name ${refB}\n` };
  }
  if (isAncestorMode) {
    const anc = checkLooseAncestryInDirs(commonState.objectsDirs, resA.sha, resB.sha, 256);
    if (anc === undefined) return undefined;
    return { exitCode: anc ? 0 : 1, stdout: '', stderr: '' };
  }
  const bases = findAllLooseMergeBasesInDirsSync(commonState.objectsDirs, resA.sha, resB.sha);
  if (bases === undefined) return undefined;
  if (bases.length === 0) return { exitCode: 1, stdout: '', stderr: '' };
  if (allMode) {
    return { exitCode: 0, stdout: bases.map((b) => `${b}\n`).join(''), stderr: '' };
  }
  return bases.length === 1 && bases[0] !== undefined
    ? { exitCode: 0, stdout: `${bases[0]}\n`, stderr: '' }
    : undefined;
}

export function tryExecGitResultInProcess(
  cwd: string,
  callerArgs: readonly string[],
  envOverride?: NodeJS.ProcessEnv,
): { readonly exitCode: number; readonly stdout: string; readonly stderr: string } | undefined {
  const run = (): { readonly exitCode: number; readonly stdout: string; readonly stderr: string } | undefined => {
    if (!isSystemGitActive() || hasGitEnvOverride() || !hasBenignGitConfigEnv(ambientEnv())) return undefined;
    let curCwd = cwd;
    let idx = 0;
    while (
      callerArgs[idx] === '--no-replace-objects'
      || callerArgs[idx] === '--no-optional-locks'
      || callerArgs[idx] === '-c'
      || callerArgs[idx] === '-C'
    ) {
      if (callerArgs[idx] === '-c') {
        const pair = callerArgs[idx + 1];
        if (pair === undefined || !isBenignInlineConfigPair(pair)) return undefined;
        idx += 2;
      } else if (callerArgs[idx] === '-C') {
        const nextDir = callerArgs[idx + 1];
        if (!nextDir) return undefined;
        curCwd = resolve(curCwd, nextDir);
        idx += 2;
      } else {
        idx += 1;
      }
    }
    const rest = idx === 0 ? callerArgs : callerArgs.slice(idx);
    if (rest[0] === 'merge-base') {
      return tryExecMergeBaseSync(curCwd, rest.slice(1));
    }
    if (rest[0] !== 'status' && rest[0] !== 'rev-parse') return undefined;
    const okOut = tryExecGitSyncBody(cwd, callerArgs);
    if (okOut !== undefined) {
      return { exitCode: 0, stdout: okOut, stderr: '' };
    }
    if (
      rest[0] === 'rev-parse'
      && (
        (rest.length === 3 && rest[1] === '--verify')
        || (rest.length === 4 && rest[1] === '--verify' && (rest[2] === '--quiet' || rest[2] === '--end-of-options'))
      )
    ) {
      const target = rest[rest.length - 1];
      const quiet = rest[2] === '--quiet';
      const dirs = target === undefined ? undefined : resolveLocalGitDirsSync(curCwd);
      if (target !== undefined && dirs !== undefined) {
        const classified = classifySimpleRefSync(curCwd, dirs, target);
        if (classified?.kind === 'missing') {
          return {
            exitCode: quiet ? 1 : 128,
            stdout: '',
            stderr: quiet ? '' : 'fatal: Needed a single revision\n',
          };
        }
      }
    }
    return undefined;
  };
  const readOnly = isReadOnlyGitCall(callerArgs);
  if (!readOnly) invalidateMutableSyncTurnGitState(callerArgs);
  else scheduleSyncTurnGitCacheClear();
  const out = prefersNativeGit() ? undefined : envOverride !== undefined ? withAmbientEnv(envOverride, run) : run();
  if (!readOnly) invalidateMutableSyncTurnGitState(callerArgs);
  return out;
}
