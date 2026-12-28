import { lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  applyCleanTreeTransitionSync, runCommitMerge, tryExecFixtureGitSync as tryExecOtherFixtureGitSync,
} from './git-operations.test.fixture.js';
import {
  checkLooseAncestryInDirs, gitCommandIndex, hasPackedRefsTurnSync, inspectGlobalHooksOrGpgSync, isCleanWorktreeAtHeadSync,
  isSimpleValidBranchName, parseGitCall, parsePlainLocalCommitConfig, readLooseCommitTreeInDirs, resolveLocalGitDirsSync,
  resolveObjectsDirs, runGitCall, tryResolveLooseCommitSync, unsafeLocalTreeConfig,
} from './git.js';

function runMergeCommand(initialCwd: string, callerArgs: readonly string[]): string | undefined {
  const inline = parseGitCall(initialCwd, callerArgs);
  if (inline === undefined) return undefined;
  const { cwd, env, rest, inlineHooksNull } = inline;
  const sub = rest[0];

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

  return runCommitMerge(inline);
}

export function tryExecFixtureGitSync(
  cwd: string,
  callerArgs: readonly string[],
  envOverride?: NodeJS.ProcessEnv,
): string | undefined {
  return callerArgs[gitCommandIndex(callerArgs)] === 'merge'
    ? runGitCall(callerArgs, envOverride, () => runMergeCommand(cwd, callerArgs))
    : tryExecOtherFixtureGitSync(cwd, callerArgs, envOverride);
}
