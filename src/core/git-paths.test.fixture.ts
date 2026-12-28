import {
  lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  isUnsafeWindowsWorktree, removeEmptyParentsSync, tryExecFixtureGitSync as tryExecOtherFixtureGitSync,
} from './git-operations.test.fixture.js';
import {
  detectRepoObjectFormatSync, flattenLooseGeneralTreeSync, gitCommandIndex, hashDiskItemSync, isUnsafeWindowsEntry,
  parseGeneralDircV2Index, parseGitCall, readLooseCommitTreeInDirs, resolveLocalGitDirsSync, resolveObjectsDirs, runGitCall,
  tryResolveLooseCommitSync, writeGeneralDircV2Index, writeLooseSha1ObjectSync, type DiskFileEntry, type GeneralIndexEntry,
} from './git.js';

function runPathCommand(initialCwd: string, callerArgs: readonly string[]): string | undefined {
  const inline = parseGitCall(initialCwd, callerArgs);
  if (inline === undefined) return undefined;
  const { cwd, rest } = inline;
  const sub = rest[0];

  if (isUnsafeWindowsWorktree(cwd)) return undefined;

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

  return undefined;
}

const pathCommands = /^(?:mv|rm)$/;

export function tryExecFixtureGitSync(
  cwd: string,
  callerArgs: readonly string[],
  envOverride?: NodeJS.ProcessEnv,
): string | undefined {
  return pathCommands.test(callerArgs[gitCommandIndex(callerArgs)] ?? '')
    ? runGitCall(callerArgs, envOverride, () => runPathCommand(cwd, callerArgs))
    : tryExecOtherFixtureGitSync(cwd, callerArgs, envOverride);
}
