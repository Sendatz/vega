import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  applyCleanTreeTransitionSync, canUpdateLooseFiles, isUnsafeWindowsWorktree, removeDroppedFilesSync,
  tryExecFixtureGitSync as tryExecOtherFixtureGitSync, writeLooseTreeFilesAndIndexSync,
} from './git-operations.test.fixture.js';
import {
  checkLooseAncestryInDirs, configMayMatch, detectRepoObjectFormatSync, flattenLooseGeneralTreeSync, gitCommandIndex,
  hasPackedRefsTurnSync, inspectGlobalHooksOrGpgSync, isCleanWorktreeAtHeadSync, isSimpleValidBranchName, parseGitCall,
  parsePlainLocalCommitConfig, readLooseCommitTreeInDirs, resolveLocalGitDirsSync, resolveObjectsDirs, runGitCall,
  tryMergeTwoLooseFlatTreesSync, tryResolveLooseCommitSync, tryStatusPorcelainV1SimpleSync, unsafeLocalTreeConfig,
  userAttributesMayApply, userConfigPaths, writeLooseSha1ObjectSync, type LocalGitDirs,
} from './git.js';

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

function runCommitMerge(inline: NonNullable<ReturnType<typeof parseGitCall>>): string | undefined {
  const { cwd, env, rest } = inline;
  const sub = rest[0];

  if (sub === 'merge' && isUnsafeWindowsWorktree(cwd)) return undefined;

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

  return undefined;
}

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
