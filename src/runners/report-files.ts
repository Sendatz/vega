import { lstatSync, readlinkSync, realpathSync, type Stats } from 'node:fs';
import { dirname, isAbsolute, join, parse, relative, sep } from 'node:path';

export interface TestWorkspace {
  readonly cwd: string;
  readonly root: string;
}

export type NamesFile = (name: string, whenExhausted?: boolean) => boolean;

const MAX_FILE_PROBES = 256;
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

export function workspaceFiles(workspace: TestWorkspace | undefined): NamesFile {
  if (workspace === undefined) return () => false;
  const known = new Map<string, boolean>();
  const probe = (name: string): boolean => {
    try {
      const real = realpathSync.native(workspace.root);
      const spellings = [unnormalized(process.cwd(), workspace.root), real]
        .map((spelling) => spelling.split(SEPARATOR).filter(isStep));
      const cwd = unnormalized(process.cwd(), workspace.cwd);
      return isFileWithin({ real, spellings }, unnormalized(cwd, name));
    } catch {
      return false;
    }
  };
  return (name, whenExhausted = true) => {
    const cached = known.get(name);
    if (cached !== undefined) return cached;
    if (known.size >= MAX_FILE_PROBES) return whenExhausted;
    const result = probe(name);
    known.set(name, result);
    return result;
  };
}

const CONTROL_CHARACTERS: Readonly<Record<string, string>> = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };

// Node prints control characters in a name as backslash sequences, which a file name can also hold.
export function namesReportedFile(namesFile: NamesFile, name: string, whenExhausted?: boolean): boolean {
  return namesFile(name, whenExhausted) || namesFile(
    name.replace(/\\([bfnrtv])/g, (sequence, letter: string) => CONTROL_CHARACTERS[letter] ?? sequence),
    whenExhausted,
  );
}
