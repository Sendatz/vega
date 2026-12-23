import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, join, parse, relative, sep } from 'node:path';
import { parsePackSource } from './core/pack-sources.js';
import type { PackRegistration } from './types.js';

export function repositoryPackPath(root: string, path: string): string | undefined {
  const local = relative(root, path);
  if (local !== '..' && !local.startsWith(`..${sep}`) && !isAbsolute(local)) return local;

  let ancestor = parse(path).root;
  for (const segment of path.slice(ancestor.length).split(sep)) {
    ancestor = join(ancestor, segment);
    if (!existsSync(ancestor)) break;
    if (realpathSync.native(ancestor) === root) return relative(ancestor, path);
  }
  return undefined;
}

export async function landedPackRegistration(
  registration: PackRegistration, root: string,
  fallback: (registration: PackRegistration, root: string) => Promise<PackRegistration>,
): Promise<PackRegistration> {
  const parsed = parsePackSource(registration.source, root);
  const path = parsed.kind === 'file' ? repositoryPackPath(root, parsed.path) : undefined;
  return path === undefined ? fallback(registration, root) : { ...registration, source: `./${path.replaceAll(sep, '/')}` };
}
