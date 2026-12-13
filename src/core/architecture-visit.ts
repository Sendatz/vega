import ts from 'typescript';
import { dynamicDependency } from './architecture-dynamic-dependency.js';
import { functionShape, type FunctionShape } from './architecture-function-shape.js';
import { stateCandidate, type ArchitectureProposal } from './architecture-state.js';
import type { collectStaticImport } from './architecture-static-imports.js';

export function visitArchitecture(
  sourceFile: ts.SourceFile,
  facts: { readonly functions: FunctionShape[]; readonly stateCandidates: ArchitectureProposal[] },
  addDependency: Parameters<typeof collectStaticImport>[3],
): void {
  const visit = (node: ts.Node): void => {
    const specifier = dynamicDependency(node);
    if (specifier !== undefined) addDependency(specifier, node, [], true);
    const shape = functionShape(sourceFile.fileName, sourceFile, node);
    if (shape !== undefined) facts.functions.push(shape);
    const candidate = stateCandidate(sourceFile.fileName, sourceFile, node);
    if (candidate !== undefined) facts.stateCandidates.push(candidate);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
}
