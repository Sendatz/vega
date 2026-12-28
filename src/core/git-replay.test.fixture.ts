import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  canUpdateLooseFiles, isUnsafeWindowsWorktree, removeDroppedFilesSync, tryExecFixtureGitSync as tryExecOtherFixtureGitSync,
  writeLooseTreeFilesAndIndexSync,
} from './git-operations.test.fixture.js';
import {
  detectRepoObjectFormatSync, findAllLooseMergeBasesInDirsSync, flattenLooseGeneralTreeSync, gitCommandIndex, hasPackedRefsTurnSync, inspectGlobalHooksOrGpgSync,
  isCleanWorktreeAtHeadSync, parseGitCall, parsePlainLocalCommitConfig, readLooseCommitParentsInDirs, readLooseCommitTreeInDirs,
  resolveLocalGitDirsSync, resolveObjectsDirs, runGitCall, tryMergeTwoLooseFlatTreesSync, tryReadLooseObjectFromDirs,
  tryResolveLooseCommitSync, writeLooseSha1ObjectSync, type DiskFileEntry,
} from './git.js';

function runReplayCommand(initialCwd: string, callerArgs: readonly string[]): string | undefined {
  const inline = parseGitCall(initialCwd, callerArgs);
  if (inline === undefined) return undefined;
  const { cwd, env, rest } = inline;
  const sub = rest[0];

  if (isUnsafeWindowsWorktree(cwd)) return undefined;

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

  return undefined;
}

const replayCommands = /^(?:cherry-pick|rebase)$/;

export function tryExecFixtureGitSync(
  cwd: string,
  callerArgs: readonly string[],
  envOverride?: NodeJS.ProcessEnv,
): string | undefined {
  return replayCommands.test(callerArgs[gitCommandIndex(callerArgs)] ?? '')
    ? runGitCall(callerArgs, envOverride, () => runReplayCommand(cwd, callerArgs))
    : tryExecOtherFixtureGitSync(cwd, callerArgs, envOverride);
}
