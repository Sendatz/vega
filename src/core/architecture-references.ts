import type { Dependency } from './architecture-dependency.js';
import { resolveExportChain } from './architecture-export-chain.js';
import type { ExportEntry } from './architecture-export-record.js';
import type { ArchitectureProposal } from './architecture-state.js';

interface FileFacts {
  readonly exports: ReadonlyMap<string, ExportEntry>;
  readonly stars: readonly string[];
  readonly dependencies: readonly Dependency[];
}

const testFilePattern = /(?:\.(?:test|spec)\.[^/]+$|(?:^|\/)__tests__\/)/;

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

export function unreferencedExportProposals(facts: ReadonlyMap<string, FileFacts>): ArchitectureProposal[] {
  const referenced = referencedExports(facts);
  const proposals: ArchitectureProposal[] = [];
  for (const [file, fileFacts] of facts) {
    if (testFilePattern.test(file) || referenced.files.has(file)) continue;
    for (const entry of fileFacts.exports.values()) {
      if (entry.from !== undefined || referenced.names.has(`${file}\0${entry.name}`)) continue;
      proposals.push({
        kind: 'unreferenced-export',
        file,
        line: entry.line,
        column: entry.column,
        message: `Export "${entry.name}" is not imported anywhere in this snapshot.`,
        suggestion: 'Drop the export keyword, or delete the declaration if it has no other use. Keep it if it is public package API.',
      });
    }
  }
  return proposals;
}
