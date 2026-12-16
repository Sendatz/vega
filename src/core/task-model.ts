export type TaskModel = Readonly<
  { kind: 'missing' } | { kind: 'ambiguous' } | { kind: 'specified'; id: string }
>;

const ID_COMPONENT = /^[a-z0-9]+(?:[._:+-][a-z0-9]+)*$/i;
const IMPLICIT_SELECTOR = /(?:^|:)(?:auto|default|unknown)$|(?:^|[:-])latest(?:$|:)/;
const QUALIFIER_SUFFIX = /-(?:cli|minimal|low|medium|high|xhigh|max)$/;
const GENERIC_NAMES = new Set([
  'codex', 'claude', 'claude-code', 'devin', 'copilot', 'github-copilot', 'cursor', 'cursor-agent',
  'sonnet', 'opus', 'haiku', 'claude-sonnet', 'claude-opus', 'claude-haiku', 'gpt', 'gemini',
]);

function genericName(leaf: string): string {
  let name = leaf.replace(/[._:+]/g, '-');
  while (QUALIFIER_SUFFIX.test(name)) name = name.replace(QUALIFIER_SUFFIX, '');
  return name;
}

function isConcrete(leaf: string): boolean {
  if (!/[a-z]/.test(leaf) || !/[0-9-]/.test(leaf)) return false;
  return !IMPLICIT_SELECTOR.test(leaf) && !GENERIC_NAMES.has(genericName(leaf));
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
