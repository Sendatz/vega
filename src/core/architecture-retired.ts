import { resolveExportChain } from './architecture-export-chain.js';
import { moduleOf } from './architecture-paths.js';
import type { ArchitecturePolicy, RetiredExport } from './architecture-policy.js';

export function createRetiredLookup(
  policy: ArchitecturePolicy,
  facts: Parameters<typeof resolveExportChain>[0],
): (file: string, target: string, imported: string) => RetiredExport | undefined {
  const retired = new Map(policy.retired.map((entry) => [`${entry.module}\0${entry.export}`, entry]));
  return (file, target, imported) => {
    const owner = moduleOf(policy, file);
    const chain = resolveExportChain(facts, target, imported) ?? [{ file: target, name: imported }];
    return chain.map((site) => {
      const module = moduleOf(policy, site.file);
      return module === undefined || module.id === owner?.id ? undefined : retired.get(`${module.id}\0${site.name}`);
    }).find((match) => match !== undefined);
  };
}
