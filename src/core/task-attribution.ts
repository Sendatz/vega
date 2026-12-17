import { isAgentHarness, type AgentHarness } from './agent-router.js';
import { classifyTaskModel } from './task-model.js';

export type TaskAttribution = Readonly<
  { kind: 'declared'; model: string; harness?: AgentHarness } | { kind: 'missing' } | { kind: 'ambiguous' }
>;

export function snapshotTaskIdentity(
  input: { readonly model?: string; readonly harness?: string },
): TaskAttribution {
  const model = Object.hasOwn(input, 'model') ? input.model : undefined;
  const harness = Object.hasOwn(input, 'harness') ? input.harness : undefined;
  if (model === undefined && harness === undefined) return { kind: 'missing' };
  const declared = classifyTaskModel(model);
  if (declared.kind !== 'specified') return { kind: 'ambiguous' };
  if (harness === undefined) return { kind: 'declared', model: declared.id };
  return isAgentHarness(harness) ? { kind: 'declared', model: declared.id, harness } : { kind: 'ambiguous' };
}

export function isTaskAttribution(value: unknown): value is TaskAttribution {
  if (typeof value !== 'object' || value === null || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const record = value as Readonly<Record<string, unknown>>;
  const keys = Reflect.ownKeys(record);
  const hasExactly = (...expected: string[]): boolean =>
    keys.length === expected.length && expected.every((key) => Object.hasOwn(record, key));
  if (record.kind === 'missing' || record.kind === 'ambiguous') return hasExactly('kind');
  if (record.kind !== 'declared' || classifyTaskModel(record.model).kind !== 'specified') return false;
  if (hasExactly('kind', 'model')) return true;
  return hasExactly('kind', 'model', 'harness') && isAgentHarness(record.harness);
}
