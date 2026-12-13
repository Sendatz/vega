import type { Dependency } from './architecture-dependency.js';
import { moduleOf } from './architecture-paths.js';
import type { ArchitecturePolicy } from './architecture-policy.js';
import type { ArchitectureFinding } from './architecture-ratchet.js';

export function forbiddenEdge(policy: ArchitecturePolicy, dependency: Dependency): Omit<ArchitectureFinding, 'introduced'> | undefined {
  const owner = moduleOf(policy, dependency.file);
  const target = moduleOf(policy, dependency.target);
  if (owner === undefined || target === undefined || owner.id === target.id || owner.allow.includes(target.id)) return undefined;
  return {
    ruleId: 'architecture/forbidden-edge',
    file: dependency.file,
    line: dependency.line,
    column: dependency.column,
    message: `Module "${owner.id}" must not depend on module "${target.id}" (imports "${dependency.specifier}").`,
    fixHint: `Route the dependency through an allowed module or add "${target.id}" to "${owner.id}".allow in the policy.`,
  };
}
