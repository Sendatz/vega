import {
  lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync,
  statSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  detectRepoObjectFormatSync,
  gitCommandIndex, hasPackedRefsTurnSync,
  inspectGlobalHooksOrGpgSync, inspectWorktreeConfigSafetySync, isCleanWorktreeAtHeadSync, isSimpleValidBranchName,
  needsWindowsAttributes, parseGeneralDircV2Index, parseGitCall, parsePlainLocalCommitConfig,
  readLooseBlobBytesInDirs, readLooseCommitTreeInDirs, resolveLocalGitDirsSync,
  resolveObjectsDirs, runGitCall, tryExecGitSyncInProcess,
  tryResolveLooseCommitSync, userAttributesMayApply,
  writeGeneralDircV2Index, type GeneralIndexEntry,
  mayBeHeldByAnotherWorktree, branchChangeBlocker, applyCleanTreeTransitionSync, trySwitchCleanLooseTreeGeneralSync,
} from './git.js';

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

function runFixtureCommand(initialCwd: string, callerArgs: readonly string[]): string | undefined {
  const inline = parseGitCall(initialCwd, callerArgs);
  if (inline === undefined) return undefined;
  const { cwd, env, rest, inlineHooksNull } = inline;
  const sub = rest[0];

  if (sub === 'checkout' || sub === 'switch') {
    return tryFastCheckoutOrSwitchSync(cwd, rest, env, inlineHooksNull);
  }

  return undefined;
}

const fixtureCommands = /^(?:checkout|switch)$/;

export function tryExecFixtureGitSync(
  cwd: string,
  callerArgs: readonly string[],
  envOverride?: NodeJS.ProcessEnv,
): string | undefined {
  return fixtureCommands.test(callerArgs[gitCommandIndex(callerArgs)] ?? '')
    ? runGitCall(callerArgs, envOverride, () => runFixtureCommand(cwd, callerArgs))
    : tryExecGitSyncInProcess(cwd, callerArgs, envOverride);
}
