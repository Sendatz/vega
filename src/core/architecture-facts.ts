import ts from 'typescript';
import { createDependencyRecorder, type Dependency } from './architecture-dependency.js';
import type { ExplicitBinding, ImportSource } from './architecture-export-identity.js';
import { createExportRecorder, type ExportEntry } from './architecture-export-record.js';
import { collectExportStatement } from './architecture-export-statement.js';
import type { FunctionShape } from './architecture-function-shape.js';
import type { ArchitectureProposal } from './architecture-state.js';
import { collectStaticImport } from './architecture-static-imports.js';
import { visitArchitecture } from './architecture-visit.js';
import type { createSnapshotResolver } from './snapshot-resolver.js';

export interface FileFacts {
  readonly exports: Map<string, ExportEntry>;
  readonly bindings: Map<string, ExplicitBinding[]>;
  readonly stars: string[];
  readonly imports: Map<string, ImportSource>;
  readonly dependencies: Dependency[];
  readonly functions: FunctionShape[];
  readonly stateCandidates: ArchitectureProposal[];
}

export function collectFacts(file: string, text: string, resolve: ReturnType<typeof createSnapshotResolver>): FileFacts {
  const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const facts: FileFacts = {
    exports: new Map(), bindings: new Map(), stars: [], imports: new Map(), dependencies: [], functions: [], stateCandidates: [],
  };
  const addExport = createExportRecorder(sourceFile, facts);
  const addDependency = createDependencyRecorder(sourceFile, resolve, facts.dependencies);
  for (const statement of sourceFile.statements) {
    if (ts.isImportDeclaration(statement) || ts.isImportEqualsDeclaration(statement)) {
      collectStaticImport(sourceFile, statement, facts.imports, addDependency);
    } else {
      collectExportStatement(sourceFile, statement, facts, addExport, addDependency);
    }
  }
  visitArchitecture(sourceFile, facts, addDependency);
  return facts;
}
