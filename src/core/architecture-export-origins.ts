import { hasCompetingBindings, type ImportSource } from './architecture-export-identity.js';

interface Entry {
  readonly kind: 'local' | 'namespace';
  readonly from?: ImportSource;
  readonly local?: string;
  readonly typeOnlyName?: string;
  readonly typeOnly?: true;
}

type FileFacts = Parameters<typeof hasCompetingBindings>[0] & {
  readonly exports: ReadonlyMap<string, Entry>;
  readonly stars: readonly string[];
  readonly typeOnlyStarIndices?: ReadonlySet<number>;
};

export const competingOrigin = 'competing';

const identifierPattern = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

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
    if (entry.typeOnly && !typeOnly) return new Set();
    const source = entry.from ?? (entry.local === undefined ? undefined : fileFacts?.imports.get(entry.local));
    if (source?.typeOnly && !typeOnly) return new Set();
    return source === undefined
      ? new Set([`${file}\0${entry.kind}\0${entry.local ?? (typeOnly ? entry.typeOnlyName : undefined) ?? name}`])
      : exportOrigins(facts, source.target, source.imported, typeOnly, seen);
  }
  if (name === 'default') return new Set();
  return new Set((fileFacts?.stars ?? []).flatMap((star, index) =>
    !typeOnly && fileFacts?.typeOnlyStarIndices?.has(index) ? [] : [...exportOrigins(facts, star, name, typeOnly, seen)]));
}

export function suppliesReplacement(
  facts: ReadonlyMap<string, FileFacts>,
  target: string,
  replacement: string,
  typeOnly: boolean,
): boolean {
  const origins = exportOrigins(facts, target, replacement, typeOnly);
  return identifierPattern.test(replacement) && origins.size === 1 && !origins.has(competingOrigin);
}
