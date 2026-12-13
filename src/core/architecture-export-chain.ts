import type { ImportSource } from './architecture-export-identity.js';

interface FileFacts {
  readonly exports: ReadonlyMap<string, { readonly from?: ImportSource }>;
  readonly stars: readonly string[];
}

interface Definition {
  readonly file: string;
  readonly name: string;
}

export function resolveExportChain(
  facts: ReadonlyMap<string, FileFacts>,
  file: string,
  name: string,
  seen = new Set<string>(),
): readonly [...Definition[], Definition] | undefined {
  const key = `${file}\0${name}`;
  if (seen.has(key)) return undefined;
  seen.add(key);
  const fileFacts = facts.get(file);
  const entry = fileFacts?.exports.get(name);
  if (entry?.from !== undefined) {
    const rest = resolveExportChain(facts, entry.from.target, entry.from.imported, seen);
    return rest === undefined ? undefined : [{ file, name }, ...rest];
  }
  if (entry !== undefined) return [{ file, name }];
  if (name === 'default') return undefined;
  for (const star of fileFacts?.stars ?? []) {
    const found = resolveExportChain(facts, star, name, seen);
    if (found !== undefined) return [{ file, name }, ...found];
  }
  return undefined;
}
