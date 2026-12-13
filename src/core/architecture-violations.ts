import { replacementText } from './architecture-bindings.js';
import { forbiddenEdge } from './architecture-edge.js';
import { suppliesReplacement } from './architecture-export-origins.js';
import type { FileFacts } from './architecture-facts.js';
import type { ArchitecturePolicy } from './architecture-policy.js';
import type { ArchitectureFinding } from './architecture-ratchet.js';
import type { MigrationEdit } from './architecture-report.js';
import { createRetiredLookup } from './architecture-retired.js';

export function detectViolations(
  policy: ArchitecturePolicy,
  facts: ReadonlyMap<string, FileFacts>,
): { findings: Omit<ArchitectureFinding, 'introduced'>[]; edits: MigrationEdit[] } {
  const findings: Omit<ArchitectureFinding, 'introduced'>[] = [];
  const edits: MigrationEdit[] = [];
  const lookup = createRetiredLookup(policy, facts);
  for (const [file, fileFacts] of facts) {
    for (const dependency of fileFacts.dependencies) {
      const edge = forbiddenEdge(policy, dependency);
      if (edge !== undefined) findings.push(edge);
      for (const bound of dependency.bindings) {
        const entry = lookup(file, dependency.target, bound.imported);
        if (entry === undefined) continue;
        const supplied = suppliesReplacement(facts, dependency.target, entry.replacement, bound.typeOnly);
        let fixHint = `Switch to "${entry.replacement}"; it does not name exactly one export of "${dependency.specifier}" so no automatic edit is offered.`;
        if (supplied) {
          fixHint = bound.editable
            ? `Import "${entry.replacement}" and keep the local name "${bound.local}" (see migration preview).`
            : `Switch to "${entry.replacement}" by hand and keep the local name "${bound.local}"; no automatic edit is supported for this syntax.`;
        }
        findings.push({
          ruleId: 'architecture/retired-import',
          file,
          line: bound.line,
          column: bound.column,
          message: `"${bound.imported}" from module "${entry.module}" is retired; use "${entry.replacement}".`,
          fixHint,
        });
        if (supplied && bound.editable) {
          edits.push({
            file, line: bound.line, column: bound.column, start: bound.start, end: bound.end,
            oldText: bound.oldText, newText: replacementText(bound, entry.replacement),
          });
        }
      }
    }
  }
  return { findings, edits };
}
