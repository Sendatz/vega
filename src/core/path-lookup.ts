import { readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, resolve, sep } from 'node:path';

const initialPlatform = process.platform;

const systemTempPrefixes: readonly string[] = (() => {
  const out = new Set<string>();
  for (const raw of [tmpdir(), '/tmp', '/private/tmp', '/var/folders']) {
    const resolved = resolve(raw);
    out.add(resolved);
    for (const canonicalize of [realpathSync, realpathSync.native]) {
      try {
        out.add(canonicalize(resolved));
      } catch {}
    }
  }
  return [...out];
})();

const immutableSystemPathDirs: ReadonlySet<string> = (() => {
  const dirs = new Set<string>();
  for (const entry of (process.env.PATH ?? process.env.Path ?? '').split(delimiter)) {
    if (!entry) continue;
    const resolved = resolve(entry);
    if (!systemTempPrefixes.some((prefix) => resolved === prefix || resolved.startsWith(prefix + sep))) {
      dirs.add(resolved);
    }
  }
  return dirs;
})();

export function collectEnvPathValues(env: NodeJS.ProcessEnv): readonly string[] {
  return Object.entries(env).flatMap(([key, value]) => key.toUpperCase() === 'PATH' && value !== undefined ? [value] : []);
}

export function isImmutableSystemPathDir(directory: string): boolean {
  return immutableSystemPathDirs.has(directory);
}

const systemDirListings = new Map<string, ReadonlySet<string> | undefined>();

function listSystemDir(directory: string): ReadonlySet<string> | undefined {
  if (systemDirListings.has(directory)) return systemDirListings.get(directory);
  let names: ReadonlySet<string> | undefined;
  try {
    names = new Set(readdirSync(directory).map((name) => name.toLowerCase()));
  } catch (error) {
    names = error instanceof Error && 'code' in error && error.code === 'ENOENT' ? new Set() : undefined;
  }
  systemDirListings.set(directory, names);
  return names;
}

export function isAbsentFromSystemPathDir(directory: string, fileName: string): boolean {
  if (process.platform !== 'win32' || initialPlatform !== 'win32') return false;
  const resolved = resolve(directory);
  if (!immutableSystemPathDirs.has(resolved)) return false;
  return listSystemDir(resolved)?.has(fileName.toLowerCase()) === false;
}
