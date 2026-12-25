import ts from 'typescript';
import { createDependencyRecorder, type Dependency } from './architecture-dependency.js';
import type { ExplicitBinding, ImportSource } from './architecture-export-identity.js';
import { createExportRecorder, type ExportEntry } from './architecture-export-record.js';
import { collectExportStatement } from './architecture-export-statement.js';
import type { FunctionShape } from './architecture-function-shape.js';
import { hasModifier } from './architecture-local-type.js';
import { namespaceMemberKind } from './architecture-namespace-member.js';
import { isArchitectureSourcePath } from './architecture-paths.js';
import type { ArchitectureProposal } from './architecture-state.js';
import { collectStaticImport } from './architecture-static-imports.js';
import { visitArchitecture } from './architecture-visit.js';
import { createSnapshotResolver } from './snapshot-resolver.js';

export interface FileFacts {
  readonly exports: Map<string, ExportEntry>;
  readonly bindings: Map<string, ExplicitBinding[]>;
  readonly stars: string[];
  typeOnlyStarIndices?: Set<number>;
  readonly imports: Map<string, ImportSource>;
  readonly dependencies: Dependency[];
  readonly functions: FunctionShape[];
  readonly stateCandidates: ArchitectureProposal[];
  unresolvedImports?: ArchitectureProposal[];
}

export function collectFacts(file: string, text: string, resolve: ReturnType<typeof createSnapshotResolver>): FileFacts {
  const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const facts: FileFacts = {
    exports: new Map(), bindings: new Map(), stars: [], imports: new Map(), dependencies: [], functions: [], stateCandidates: [],
  };
  const addExport = createExportRecorder(sourceFile, facts);
  const addDependency = createDependencyRecorder(sourceFile, resolve, facts.dependencies, (proposal) => {
    (facts.unresolvedImports ??= []).push(proposal);
  });
  for (const statement of sourceFile.statements) {
    if (ts.isImportDeclaration(statement) || ts.isImportEqualsDeclaration(statement)) {
      collectStaticImport(sourceFile, statement, facts.imports, addDependency);
      if (ts.isImportEqualsDeclaration(statement) && !statement.isTypeOnly && ts.isQualifiedName(statement.moduleReference)
        && hasModifier(statement, ts.SyntaxKind.ExportKeyword)
        && namespaceMemberKind(sourceFile, statement.moduleReference) === 'value') {
        addExport(statement.name.text, statement.name);
      }
    } else {
      collectExportStatement(sourceFile, statement, facts, addExport, addDependency, resolve);
    }
  }
  visitArchitecture(sourceFile, facts, addDependency);
  return facts;
}

export function collectSnapshotFacts(sources: ReadonlyMap<string, string>): ReadonlyMap<string, FileFacts> {
  const paths = [...sources.keys()].filter(isArchitectureSourcePath).sort();
  const resolve = createSnapshotResolver(new Set(paths));
  const facts = new Map<string, FileFacts>();
  for (const path of paths) facts.set(path, collectFacts(path, sources.get(path) ?? '', resolve));
  return facts;
}
