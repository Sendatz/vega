import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

export interface TestWorkspace {
  readonly cwd: string;
  readonly root: string;
}

export type NamesFile = (name: string, whenExhausted?: boolean) => boolean;

const MAX_FILE_PROBES = 256;
const MAX_SYMLINK_HOPS = 8;

function isInside(root: string, path: string): boolean {
  const fromRoot = relative(root, path);
  return !isAbsolute(fromRoot) && fromRoot !== '..' && !fromRoot.startsWith(`..${sep}`);
}

function isFileWithin(root: string, path: string): boolean {
  let pending = relative(root, path).split(sep);
  let current = root;
  let hops = 0;
  while (pending.length > 0) {
    const next = join(current, pending.shift() ?? '');
    if (!lstatSync(next).isSymbolicLink()) {
      current = next;
      continue;
    }
    const target = resolve(current, readlinkSync(next));
    hops += 1;
    if (hops > MAX_SYMLINK_HOPS || !isInside(root, target)) return true;
    pending = [...relative(root, target).split(sep), ...pending];
    current = root;
  }
  return lstatSync(current).isFile();
}

export function workspaceFiles(workspace: TestWorkspace | undefined): NamesFile {
  if (workspace === undefined) return () => false;
  const known = new Map<string, boolean>();
  const probe = (name: string): boolean => {
    try {
      const path = resolve(workspace.cwd, name);
      const root = [resolve(workspace.root), realpathSync(workspace.root)].find((entry) => isInside(entry, path));
      return root !== undefined && isFileWithin(root, path);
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
