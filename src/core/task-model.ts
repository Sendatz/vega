import { isAgentHarness } from './agent-router.js';

export type TaskModel = Readonly<
  { kind: 'missing' } | { kind: 'ambiguous' } | { kind: 'specified'; id: string }
>;

const ID_COMPONENT = /^[a-z0-9]+(?:[._:+-][a-z0-9]+)*$/i;
const IMPLICIT_SELECTORS = new Set(['auto', 'default', 'unknown', 'latest']);
const QUALIFIER_SUFFIX = /-(?:cli|fast|minimal|low|medium|high|xhigh|max)$/;
const GENERIC_NAMES = new Set([
  'codex', 'claude', 'claude-code', 'devin', 'copilot', 'github-copilot', 'cursor', 'cursor-agent',
  'sonnet', 'opus', 'haiku', 'claude-sonnet', 'claude-opus', 'claude-haiku', 'gpt', 'gemini',
  'opencode', 'build', 'grok', 'windsurf', 't3', 'swe', 'fable', 'claude-fable',
]);

function genericName(name: string): string {
  while (QUALIFIER_SUFFIX.test(name)) name = name.replace(QUALIFIER_SUFFIX, '');
  return name;
}

function isConcrete(leaf: string): boolean {
  if (!/[a-z]/.test(leaf) || !/[0-9-]/.test(leaf)) return false;
  const name = leaf.replace(/[._:+]/g, '-');
  return !name.split('-').some((token) => IMPLICIT_SELECTORS.has(token)) && !GENERIC_NAMES.has(genericName(name));
}

export function classifyTaskModel(value: unknown): TaskModel {
  if (value === undefined) return { kind: 'missing' };
  if (typeof value !== 'string') return { kind: 'ambiguous' };
  const components = value.split('/');
  const leaf = components.at(-1) ?? '';
  const specified = components.every((part) => ID_COMPONENT.test(part)) && isConcrete(leaf.toLowerCase());
  return specified ? { kind: 'specified', id: value } : { kind: 'ambiguous' };
}

export function requireTaskModelId(value: unknown): string {
  const model = classifyTaskModel(value);
  if (model.kind === 'specified') return model.id;
  throw new Error('Pass --model with a full model ID, not a model family or tool name.');
}

export function requireTaskIdentity(
  input: { readonly model?: string; readonly harness?: string },
): { readonly model?: string; readonly harness?: string } {
  const { model, harness } = input;
  if (harness === undefined) return model === undefined ? {} : { model: requireTaskModelId(model) };
  if (!isAgentHarness(harness)) {
    throw new Error('Unknown agent harness. Pass --harness with a supported ID such as claude or codex, or omit it.');
  }
  return { model: requireTaskModelId(model), harness };
}
