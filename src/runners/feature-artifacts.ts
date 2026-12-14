import { createHash } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join, posix, relative, resolve, sep } from 'node:path';
import { matchesEvidencePath } from '../core/policy-pack.js';

function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function isErrno(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

async function evidenceFiles(dir: string): Promise<readonly string[]> {
  const root = resolve(dir);
  const entries = await lstat(root)
    .then((stats) => (stats.isSymbolicLink() ? [] : readdir(root, { recursive: true, withFileTypes: true })))
    .catch((error: unknown) => {
      if (isErrno(error, 'ENOENT')) return [];
      throw error;
    });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join(posix.sep))
    .sort();
}

export async function requiredArtifacts(
  dir: string, globs: readonly string[],
): Promise<{ readonly artifacts: readonly { readonly path: string; readonly sha256: string }[]; readonly absent: readonly string[] }> {
  const files = await evidenceFiles(dir);
  const matched = new Set<string>();
  const absent: string[] = [];
  for (const glob of globs) {
    const pattern = glob.split(sep).join(posix.sep);
    const hits = files.filter((file) => file === glob || matchesEvidencePath(pattern, file));
    if (hits.length === 0) absent.push(glob);
    for (const file of hits) matched.add(file);
  }
  const artifacts = await Promise.all([...matched].map(async (path) => ({ path, sha256: sha256(await readFile(join(dir, path))) })));
  return { artifacts, absent };
}
