import {
  lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { tryExecFixtureGitSync as tryExecOtherFixtureGitSync } from './git-operations.test.fixture.js';
import {
  detectRepoObjectFormatSync, getSyncTurnCommonDirState, gitCommandIndex, inspectWorktreeConfigSafetySync, needsWindowsAttributes,
  parseGeneralDircV2Index, parseGitCall, readLooseBlobBytesInDirs, resolveLocalGitDirsSync, runGitCall, unsafeLocalTreeConfig,
  writeGeneralDircV2Index, type GeneralIndexEntry,
} from './git.js';

function runFileCommand(initialCwd: string, callerArgs: readonly string[]): string | undefined {
  const inline = parseGitCall(initialCwd, callerArgs);
  if (inline === undefined) return undefined;
  const { cwd, env, rest } = inline;
  const sub = rest[0];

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

  return undefined;
}

const fileCommands = /^(?:restore|clean)$/;

export function tryExecFixtureGitSync(
  cwd: string,
  callerArgs: readonly string[],
  envOverride?: NodeJS.ProcessEnv,
): string | undefined {
  return fileCommands.test(callerArgs[gitCommandIndex(callerArgs)] ?? '')
    ? runGitCall(callerArgs, envOverride, () => runFileCommand(cwd, callerArgs))
    : tryExecOtherFixtureGitSync(cwd, callerArgs, envOverride);
}
