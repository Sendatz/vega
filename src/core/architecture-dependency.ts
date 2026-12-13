import type ts from 'typescript';
import type { ImportBinding } from './architecture-bindings.js';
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

export function createDependencyRecorder(
  sourceFile: ts.SourceFile,
  resolve: ReturnType<typeof createSnapshotResolver>,
  dependencies: Dependency[],
): (specifier: string, node: ts.Node, bindings: ImportBinding[], wholeFile: boolean) => string | undefined {
  return (specifier, node, bindings, wholeFile) => {
    const file = sourceFile.fileName;
    const target = resolve(file, specifier);
    if (target !== undefined) {
      const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      dependencies.push({ file, specifier, target, line: line + 1, column: character + 1, bindings, wholeFile });
    }
    return target;
  };
}
