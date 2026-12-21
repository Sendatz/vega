import { lstatSync, opendirSync, readlinkSync, realpathSync, type Stats } from 'node:fs';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { matchesPrintedLabel } from './printed-label.js';

export interface TestWorkspace {
  readonly cwd: string;
  readonly root: string;
}

export type NamesFile = (name: string, whenExhausted?: boolean) => boolean;

const MAX_FILE_PROBES = 256;
const MAX_SMALL_DIR_INDEX = 64;
const MAX_SYMLINK_HOPS = 8;

const SEPARATOR = sep === '/' ? '/' : /[\\/]/;

interface Roots {
  readonly real: string;
  readonly spellings: readonly (readonly string[])[];
}

function isInside(root: string, path: string): boolean {
  const fromRoot = relative(root, path);
  return !isAbsolute(fromRoot) && fromRoot !== '..' && !fromRoot.startsWith(`..${sep}`);
}

function isStep(part: string | undefined): boolean {
  return part !== '' && part !== '.';
}

function unnormalized(base: string, path: string): string {
  return isAbsolute(path) ? path : `${base}${sep}${path}`;
}

function afterRoot(roots: Roots, parts: readonly string[]): string[] | undefined {
  for (const spelling of roots.spellings) {
    let index = 0;
    const matches = spelling.every((expected) => {
      while (!isStep(parts[index])) index += 1;
      return parts[index++] === expected;
    });
    if (matches) return parts.slice(index);
  }
  return undefined;
}

// Never normalize: the operating system applies '..' to wherever the preceding links led.
function isFileWithin(roots: Roots, path: string): boolean {
  const rooted = afterRoot(roots, path.split(SEPARATOR));
  const top = parse(path).root;
  let current = rooted === undefined ? top : roots.real;
  let pending = rooted ?? path.slice(top.length).split(SEPARATOR);
  let stats: Stats | undefined;
  let fromLinks = 0;
  let hops = 0;
  while (pending.length > 0) {
    const part = pending.shift() ?? '';
    const linked = fromLinks > 0;
    if (linked) fromLinks -= 1;
    if (!isStep(part) || part === '..') {
      if (stats?.isDirectory() === false) return false;
      if (part !== '..') continue;
      current = dirname(current);
      stats = undefined;
      if (linked && !isInside(roots.real, current)) return true;
      continue;
    }
    const next = join(current, part);
    if (!isInside(roots.real, next)) {
      if (isInside(next, roots.real)) {
        current = next;
        continue;
      }
      const reentered = afterRoot(roots, [...current.split(SEPARATOR), part, ...pending]);
      if (reentered === undefined) return false;
      current = roots.real;
      pending = reentered;
      continue;
    }
    const entry = lstatSync(next);
    if (!entry.isSymbolicLink()) {
      current = next;
      stats = entry;
      continue;
    }
    hops += 1;
    if (hops > MAX_SYMLINK_HOPS) return true;
    const target = readlinkSync(next);
    let targetParts: string[] | undefined = target.split(SEPARATOR);
    if (isAbsolute(target)) {
      targetParts = afterRoot(roots, targetParts);
      if (targetParts === undefined) return true;
      current = roots.real;
    }
    stats = undefined;
    fromLinks += targetParts.length;
    pending = [...targetParts, ...pending];
  }
  return stats?.isFile() ?? false;
}

export function isFileFallbackName(name: string): boolean {
  return /\.(?:cjs|mjs|js|cts|mts|ts|jsx|tsx)$/i.test(name.trim());
}

function isDirectoryWithoutLinks(root: string, directory: string): boolean {
  if (!isInside(root, directory)) return false;
  let current = root;
  return ['', ...relative(root, directory).split(sep)].every((part) => {
    current = join(current, part);
    return lstatSync(current).isDirectory();
  });
}

interface DirectoryScan {
  readonly reads: number;
  readonly proven: boolean;
}

function scanDirectory({ root, cwd }: TestWorkspace, limit: number): DirectoryScan {
  let reads = 0;
  try {
    // Resolving '..' as text can name another directory than the one the process ran in.
    if ([root, cwd].some((path) => path.split(SEPARATOR).includes('..'))
      || !isDirectoryWithoutLinks(resolve(root), resolve(cwd))) return { reads, proven: false };
    const directory = opendirSync(resolve(cwd));
    try {
      let holdsSource = false;
      while (reads < limit) {
        reads += 1;
        const entry = directory.readSync();
        if (entry === null) return { reads, proven: holdsSource };
        if (/[\r\n]/.test(entry.name) || !(entry.isFile() || entry.isDirectory())) break;
        holdsSource ||= entry.isFile() && isFileFallbackName(entry.name);
      }
    } finally {
      directory.closeSync();
    }
  } catch {
    return { reads, proven: false };
  }
  return { reads, proven: false };
}

interface SmallDirIndex {
  readonly exactFiles: ReadonlySet<string>;
  readonly lowerNfcEntries: ReadonlySet<string>;
}

function tryIndexSmallDir(roots: Roots, cwd: string): SmallDirIndex | null {
  if (cwd.split(SEPARATOR).includes('..')) return null;
  const cwdParts = afterRoot(roots, cwd.split(SEPARATOR));
  if (cwdParts === undefined || cwdParts.includes('..')) return null;
  const targetCwd = join(roots.real, ...cwdParts);
  try {
    if (!isDirectoryWithoutLinks(roots.real, targetCwd)) return null;
    const directory = opendirSync(targetCwd);
    try {
      const exactFiles = new Set<string>();
      const lowerNfcEntries = new Set<string>();
      let count = 0;
      for (;;) {
        const entry = directory.readSync();
        if (entry === null) return { exactFiles, lowerNfcEntries };
        count += 1;
        if (count > MAX_SMALL_DIR_INDEX) return null;
        if (entry.isFile()) exactFiles.add(entry.name);
        lowerNfcEntries.add(entry.name.toLowerCase());
        lowerNfcEntries.add(entry.name.normalize('NFC').toLowerCase());
      }
    } finally {
      directory.closeSync();
    }
  } catch {
    return null;
  }
}

type WorkspaceFiles = NamesFile & { readonly noMultilineChildren: () => boolean };

export function workspaceFiles(
  workspace: TestWorkspace | undefined,
  options?: { readonly immutableSnapshot?: boolean },
): WorkspaceFiles {
  if (workspace === undefined) return Object.assign(() => false, { noMultilineChildren: () => false });
  const immutableSnapshot = options?.immutableSnapshot === true;
  let scan: DirectoryScan | undefined;
  let resolvedWorkspace: { readonly roots: Roots; readonly cwd: string } | null | undefined;
  let smallCwdIndex: SmallDirIndex | null | undefined;
  let singleSegmentProbes = 0;
  const known = new Map<string, boolean>();
  const probe = (name: string): boolean => {
    if (resolvedWorkspace === undefined) {
      try {
        const real = realpathSync.native(workspace.root);
        const spellings = [unnormalized(process.cwd(), workspace.root), real]
          .map((spelling) => spelling.split(SEPARATOR).filter(isStep));
        const cwd = unnormalized(process.cwd(), workspace.cwd);
        resolvedWorkspace = { roots: { real, spellings }, cwd };
      } catch {
        resolvedWorkspace = null;
      }
    }
    if (resolvedWorkspace === null) return false;
    if (
      immutableSnapshot
      && name !== ''
      && name !== '.'
      && name !== '..'
      && !name.includes('/')
      && !name.includes('\\')
    ) {
      singleSegmentProbes += 1;
      if (smallCwdIndex === undefined && singleSegmentProbes >= 2) {
        smallCwdIndex = tryIndexSmallDir(resolvedWorkspace.roots, resolvedWorkspace.cwd);
      }
      if (smallCwdIndex !== null && smallCwdIndex !== undefined) {
        if (smallCwdIndex.exactFiles.has(name)) return true;
        if (
          !smallCwdIndex.lowerNfcEntries.has(name.toLowerCase())
          && !smallCwdIndex.lowerNfcEntries.has(name.normalize('NFC').toLowerCase())
        ) {
          return false;
        }
      }
    }
    try {
      return isFileWithin(resolvedWorkspace.roots, unnormalized(resolvedWorkspace.cwd, name));
    } catch {
      return false;
    }
  };
  const namesFile: NamesFile = (name, whenExhausted = true) => {
    const cached = known.get(name);
    if (cached !== undefined) return cached;
    if (known.size + (scan?.reads ?? 0) >= MAX_FILE_PROBES) return whenExhausted;
    const result = probe(name);
    known.set(name, result);
    return result;
  };
  return Object.assign(namesFile, {
    noMultilineChildren: (): boolean => {
      scan ??= scanDirectory(workspace, MAX_FILE_PROBES - known.size);
      return scan.proven;
    },
  });
}

// Node prints control characters in a name as backslash sequences, which a file name can also hold.
export function namesReportedFile(namesFile: NamesFile, name: string, whenExhausted?: boolean): boolean {
  return matchesPrintedLabel(name, (candidate) => namesFile(candidate, whenExhausted), whenExhausted);
}
