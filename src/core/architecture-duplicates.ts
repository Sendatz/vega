import type { FunctionShape } from './architecture-function-shape.js';
import type { ArchitectureProposal } from './architecture-state.js';

const testFilePattern = /(?:\.(?:test|spec)\.[^/]+$|(?:^|\/)__tests__\/)/;

interface FileFacts {
  readonly functions: readonly FunctionShape[];
}

export function duplicateFunctionProposals(facts: ReadonlyMap<string, FileFacts>): ArchitectureProposal[] {
  const groups = new Map<string, FunctionShape[]>();
  for (const [file, fileFacts] of facts) {
    if (testFilePattern.test(file)) continue;
    for (const shape of fileFacts.functions) {
      const group = groups.get(shape.hash);
      if (group === undefined) groups.set(shape.hash, [shape]);
      else group.push(shape);
    }
  }
  const proposals: ArchitectureProposal[] = [];
  for (const group of groups.values()) {
    const [first, ...rest] = group;
    if (first === undefined || rest.length === 0) continue;
    const places = group.map((shape) => `${shape.file}:${shape.line} ${shape.name}`);
    proposals.push({
      kind: 'duplicate-function',
      file: first.file,
      line: first.line,
      column: first.column,
      message: `Function "${first.name}" has the same body shape as ${rest.length} other function(s).`,
      suggestion: 'Extract one shared function in the module that owns the behavior and call it from each location.',
      relatedLocations: places,
    });
  }
  return proposals;
}
