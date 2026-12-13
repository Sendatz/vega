import { hasCompetingBindings, type ImportSource } from './architecture-export-identity.js';

interface Entry {
  readonly kind: 'local' | 'namespace';
  readonly from?: ImportSource;
  readonly local?: string;
  readonly typeOnlyName?: string;
}

type FileFacts = Parameters<typeof hasCompetingBindings>[0] & {
  readonly exports: ReadonlyMap<string, Entry>;
  readonly stars: readonly string[];
};

export const competingOrigin = 'competing';

export function exportOrigins(
  facts: ReadonlyMap<string, FileFacts>,
  file: string,
  name: string,
  typeOnly: boolean,
  seen = new Set<string>(),
): ReadonlySet<string> {
  const key = `${file}\0${name}`;
  if (seen.has(key)) return new Set();
  seen.add(key);
  const fileFacts = facts.get(file);
  if (fileFacts !== undefined && hasCompetingBindings(fileFacts, name)) return new Set([competingOrigin]);
  const entry = fileFacts?.exports.get(name);
  if (entry !== undefined) {
    const source = entry.from ?? (entry.local === undefined ? undefined : fileFacts?.imports.get(entry.local));
    return source === undefined
      ? new Set([`${file}\0${entry.kind}\0${entry.local ?? (typeOnly ? entry.typeOnlyName : undefined) ?? name}`])
      : exportOrigins(facts, source.target, source.imported, typeOnly, seen);
  }
  if (name === 'default') return new Set();
  return new Set((fileFacts?.stars ?? []).flatMap((star) => [...exportOrigins(facts, star, name, typeOnly, seen)]));
}
