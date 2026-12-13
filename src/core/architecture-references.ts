import type { Dependency } from './architecture-dependency.js';
import { resolveExportChain } from './architecture-export-chain.js';
import type { ExportEntry } from './architecture-export-record.js';

interface FileFacts {
  readonly exports: ReadonlyMap<string, ExportEntry>;
  readonly stars: readonly string[];
  readonly dependencies: readonly Dependency[];
}

export function referencedExports(facts: ReadonlyMap<string, FileFacts>): { names: Set<string>; files: Set<string> } {
  const names = new Set<string>();
  const files = new Set<string>();
  for (const fileFacts of facts.values()) {
    for (const dependency of fileFacts.dependencies) {
      if (dependency.wholeFile) files.add(dependency.target);
      for (const bound of dependency.bindings) {
        const definition = resolveExportChain(facts, dependency.target, bound.imported)?.at(-1);
        if (definition !== undefined) names.add(`${definition.file}\0${definition.name}`);
      }
    }
    for (const star of fileFacts.stars) files.add(star);
  }
  return { names, files };
}
