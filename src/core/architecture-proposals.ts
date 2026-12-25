import { duplicateFunctionProposals } from './architecture-duplicates.js';
import type { FileFacts } from './architecture-facts.js';
import { unreferencedExportProposals } from './architecture-references.js';
import type { ArchitectureProposal } from './architecture-state.js';

export function collectArchitectureProposals(facts: ReadonlyMap<string, FileFacts>): ArchitectureProposal[] {
  return [
    ...unreferencedExportProposals(facts),
    ...duplicateFunctionProposals(facts),
    ...[...facts.values()].flatMap((fileFacts) => fileFacts.stateCandidates),
    ...[...facts.values()].flatMap((fileFacts) => fileFacts.unresolvedImports ?? []),
  ];
}
