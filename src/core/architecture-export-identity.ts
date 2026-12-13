export interface ImportSource {
  readonly target: string;
  readonly imported: string;
  readonly typeOnly?: true;
}

interface UnresolvedSource {
  readonly specifier: string;
  readonly imported: string;
}

interface ReferencedBinding {
  readonly reference: string;
}

export type ExplicitBinding = ImportSource | UnresolvedSource | ReferencedBinding | string;

interface ExportFacts {
  readonly bindings: Map<string, ExplicitBinding[]>;
  readonly imports: Map<string, ImportSource>;
}

export function bindExport(facts: ExportFacts, name: string, bound: ExplicitBinding): void {
  facts.bindings.set(name, [...facts.bindings.get(name) ?? [], bound]);
}

export function hasCompetingBindings(facts: ExportFacts, name: string): boolean {
  const identities = (facts.bindings.get(name) ?? []).map((bound) => {
    const source = typeof bound !== 'string' && 'reference' in bound ? facts.imports.get(bound.reference) ?? bound.reference : bound;
    if (typeof source === 'string') return JSON.stringify(['local', source]);
    return JSON.stringify('target' in source
      ? ['resolved', source.target, source.imported]
      : ['unresolved', source.specifier, source.imported]);
  });
  return new Set(identities).size > 1;
}
