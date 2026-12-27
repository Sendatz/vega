import { createHash } from 'node:crypto';
import {
  accessSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, rmdirSync,
  statSync, unlinkSync, writeFileSync, type Stats,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  checkLooseAncestryInDirs, configMayMatch, detectRepoObjectFormatSync, encodeStattedIndexEntry, findAllLooseMergeBasesInDirsSync,
  flattenLooseGeneralTreeSync, getSyncTurnCommonDirState, gitCommandIndex, hashDiskItemSync, hasPackedRefsTurnSync, hasShallowTurnSync,
  inspectGlobalHooksOrGpgSync, inspectWorktreeConfigSafetySync, isCleanWorktreeAtHeadSync, isSimpleValidBranchName, isUnsafeWindowsEntry,
  needsWindowsAttributes, parentsOf, parseGeneralDircV2Index, parseGitCall, parseLooseTreeMapInDirs, parsePlainLocalCommitConfig,
  readLooseBlobBytesInDirs, readLooseCommitParentsInDirs, readLooseCommitTreeInDirs, readWindowsTrackedModes, resolveLocalGitDirsSync,
  resolveObjectsDirs, runGitCall, serializeIndexV2, tryExecGitSyncInProcess, tryMergeTwoLooseFlatTreesSync, tryReadLooseObjectFromDirs,
  tryResolveLooseCommitSync, tryStatusPorcelainV1SimpleSync, unsafeLocalTreeConfig, userAttributesMayApply, userConfigPaths,
  writeGeneralDircV2Index, writeLooseSha1ObjectSync, type DiskFileEntry, type GeneralIndexEntry, type LocalGitDirs,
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

function isUnsafeWindowsWorktree(cwd: string): boolean {
  const dirs = resolveLocalGitDirsSync(cwd);
  const modes = readWindowsTrackedModes(cwd);
  return process.platform === 'win32' && (dirs === undefined || modes === undefined || needsWindowsAttributes(dirs, cwd, [...modes.keys()], [...modes.keys()])
    || [...modes].some(([path, mode]) => mode === 0o120000 || path.split('/').some((name) => isUnsafeWindowsEntry(name))));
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

function runFixtureCommand(initialCwd: string, callerArgs: readonly string[]): string | undefined {
  const inline = parseGitCall(initialCwd, callerArgs);
  if (inline === undefined) return undefined;
  const { cwd, env, rest, inlineHooksNull } = inline;
  const sub = rest[0];

  if (sub === 'checkout' || sub === 'switch') {
    return tryFastCheckoutOrSwitchSync(cwd, rest, env, inlineHooksNull);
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

  if (/^(?:mv|merge|cherry-pick|rebase|rm|clean)$/.test(sub ?? '') && isUnsafeWindowsWorktree(cwd)) return undefined;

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

  return undefined;
}

const fixtureCommands = /^(?:checkout|switch|restore|merge|mv|cherry-pick|rm|clean|reset|rebase)$/;

export function tryExecFixtureGitSync(
  cwd: string,
  callerArgs: readonly string[],
  envOverride?: NodeJS.ProcessEnv,
): string | undefined {
  return fixtureCommands.test(callerArgs[gitCommandIndex(callerArgs)] ?? '')
    ? runGitCall(callerArgs, envOverride, () => runFixtureCommand(cwd, callerArgs))
    : tryExecGitSyncInProcess(cwd, callerArgs, envOverride);
}
