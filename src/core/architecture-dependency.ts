import type ts from 'typescript';
import type { ImportBinding } from './architecture-bindings.js';
import { isArchitectureSourcePath } from './architecture-paths.js';
import type { ArchitectureProposal } from './architecture-state.js';
import type { createSnapshotResolver } from './snapshot-resolver.js';

export interface Dependency {
  readonly file: string;
  readonly specifier: string;
  readonly target: string;
  readonly line: number;
  readonly column: number;
  readonly bindings: readonly ImportBinding[];
  readonly wholeFile: boolean;
}

function namesRelativeScript(specifier: string): boolean {
  return /^\.\.?(?:\/|$)/.test(specifier) && !/[?#]/.test(specifier)
    && (isArchitectureSourcePath(specifier) || /(?:^|\/)(?:\.{0,2}|[^./]+)$/.test(specifier));
}

export function createDependencyRecorder(
  sourceFile: ts.SourceFile,
  resolve: ReturnType<typeof createSnapshotResolver>,
  dependencies: Dependency[],
  onUnresolved?: (proposal: ArchitectureProposal) => void,
): (specifier: string, node: ts.Node, bindings: ImportBinding[], wholeFile: boolean) => string | undefined {
  const locate = (node: ts.Node): { readonly line: number; readonly column: number } => {
    const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    return { line: line + 1, column: character + 1 };
  };
  return (specifier, node, bindings, wholeFile) => {
    const file = sourceFile.fileName;
    const target = resolve(file, specifier);
    if (target !== undefined) {
      dependencies.push({ file, specifier, target, ...locate(node), bindings, wholeFile });
    } else if (onUnresolved !== undefined && namesRelativeScript(specifier)) {
      onUnresolved({
        kind: 'unresolved-import',
        file,
        ...locate(node),
        message: `Relative module specifier ${JSON.stringify(specifier)} matches no JavaScript or TypeScript source file in this snapshot.`,
        suggestion: 'Commit the missing file or correct the specifier. Keep it if a build step or another loader supplies the module.',
      });
    }
    return target;
  };
}
