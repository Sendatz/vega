import { lstatSync, mkdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  canUpdateLooseFiles, removeEmptyParentsSync, tryExecFixtureGitSync as tryExecOtherFixtureGitSync,
  writeLooseTreeFilesAndIndexSync,
} from './git-operations.test.fixture.js';
import {
  detectRepoObjectFormatSync, flattenLooseGeneralTreeSync, gitCommandIndex, hasPackedRefsTurnSync, hasShallowTurnSync,
  needsWindowsAttributes, parseGeneralDircV2Index, parseGitCall, readLooseCommitParentsInDirs, readLooseCommitTreeInDirs,
  resolveLocalGitDirsSync, resolveObjectsDirs, runGitCall, tryResolveLooseCommitSync, unsafeLocalTreeConfig,
  type GeneralIndexEntry,
} from './git.js';

function runResetCommand(initialCwd: string, callerArgs: readonly string[]): string | undefined {
  const inline = parseGitCall(initialCwd, callerArgs);
  if (inline === undefined) return undefined;
  const { cwd, rest } = inline;
  const sub = rest[0];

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

  return undefined;
}

export function tryExecFixtureGitSync(
  cwd: string,
  callerArgs: readonly string[],
  envOverride?: NodeJS.ProcessEnv,
): string | undefined {
  return callerArgs[gitCommandIndex(callerArgs)] === 'reset'
    ? runGitCall(callerArgs, envOverride, () => runResetCommand(cwd, callerArgs))
    : tryExecOtherFixtureGitSync(cwd, callerArgs, envOverride);
}
