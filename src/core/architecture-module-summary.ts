import { moduleOf } from './architecture-paths.js';
import type { ArchitecturePolicy } from './architecture-policy.js';

export interface ArchitectureModuleSummary {
  readonly id: string;
  readonly root: string;
  readonly files: number;
  readonly exports: number;
  readonly dependsOn: readonly string[];
}

interface FileFacts {
  readonly exports: ReadonlyMap<string, unknown>;
  readonly dependencies: readonly { readonly target: string }[];
}

interface ModuleTotals {
  files: number;
  exports: number;
  readonly dependsOn: Set<string>;
}

export function summarizeModules(
  policy: ArchitecturePolicy,
  facts: ReadonlyMap<string, FileFacts>,
): ArchitectureModuleSummary[] {
  const totalsById = new Map<string, ModuleTotals>();
  for (const [file, fileFacts] of facts) {
    const owner = moduleOf(policy, file);
    if (owner === undefined) continue;
    const totals = totalsById.get(owner.id) ?? { files: 0, exports: 0, dependsOn: new Set<string>() };
    totalsById.set(owner.id, totals);
    totals.files += 1;
    totals.exports += fileFacts.exports.size;
    for (const dependency of fileFacts.dependencies) {
      const target = moduleOf(policy, dependency.target);
      if (target !== undefined && target.id !== owner.id) totals.dependsOn.add(target.id);
    }
  }
  return policy.modules.map(({ id, root }) => {
    const totals = totalsById.get(id);
    return {
      id,
      root,
      files: totals?.files ?? 0,
      exports: totals?.exports ?? 0,
      dependsOn: [...(totals?.dependsOn ?? [])].sort(),
    };
  });
}
