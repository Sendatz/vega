import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type SkillStatus =
  | { readonly name: string; readonly installed: true; readonly path: string }
  | { readonly name: string; readonly installed: false; readonly path?: never };

export interface SkillEcosystemReport {
  readonly bundled: readonly SkillStatus[];
  readonly pstack: readonly SkillStatus[];
  readonly companions: readonly SkillStatus[];
  readonly hasPstack: boolean;
  readonly pstackSkillPath?: string;
  readonly pstackAdapterPath?: string;
}

export const BUNDLED_SKILLS = ['svega', 'svega-help', 'svega-pack', 'svega-verify', 'svega-autopilot', 'svega-evolve'] as const;
export const RETIRED_SKILLS: readonly string[] = [];
const pstackSkills = ['poteto-mode', 'architect', 'blast-radius', 'ketchup', 'interrogate', 'arena', 'no-comments', 'correct'];
const companionSkills = ['orca-cli', 'orchestration', 'figma-design-to-code', 'notion-spec-to-implementation'];

export function discoverSkillEcosystem(options: {
  readonly homeDir?: string;
  readonly svegaRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
} = {}): SkillEcosystemReport {
  const env = options.env ?? process.env;
  const home = resolve(options.homeDir ?? (env.HOME || homedir()));
  const svegaRoot = resolve(options.svegaRoot ?? fileURLToPath(new URL('../../', import.meta.url)));
  const pluginRoots = [join(home, '.gemini/config/plugins/pstack'), join(home, '.cursor/plugins/pstack')];
  const looseSkills = [join(home, '.agents/skills'), join(home, '.claude/skills')];
  const pstackDirs = [...pluginRoots.map((root) => join(root, 'skills')), ...looseSkills];
  const companionDirs = [...looseSkills, join(home, '.cursor/skills'), join(home, '.gemini/skills')];

  const pstack = pstackSkills.map((name) => findSkill(name, pstackDirs));
  const pstackSkillPath = pstack.find(({ name }) => name === 'poteto-mode')?.path;
  const pstackAdapterPath = pluginRoots.map((root) => join(root, 'docs/harness/claude-code.md')).find(isFile);
  return {
    bundled: BUNDLED_SKILLS.map((name) => findSkill(name, [join(svegaRoot, 'skills')])),
    pstack,
    companions: companionSkills.map((name) => findSkill(name, companionDirs)),
    hasPstack: pstack.some(({ installed }) => installed),
    ...(pstackSkillPath === undefined ? {} : { pstackSkillPath }),
    ...(pstackAdapterPath === undefined ? {} : { pstackAdapterPath }),
  };
}

export function formatSkillEcosystemText(report: SkillEcosystemReport): string {
  const lines = [
    'Bundled skills', ...report.bundled.map(formatSkill),
    'pstack skills', ...report.pstack.map(formatSkill),
    'Companion skills', ...report.companions.map(formatSkill),
  ];
  if (report.pstackAdapterPath !== undefined) lines.push(`pstack adapter — ${report.pstackAdapterPath}`);
  return lines.join('\n');
}

function formatSkill(skill: SkillStatus): string {
  return `  ${skill.name} — ${skill.installed ? skill.path : 'missing'}`;
}

function findSkill(name: string, roots: readonly string[]): SkillStatus {
  const path = roots.map((root) => join(root, name, 'SKILL.md')).find(isFile);
  return path === undefined ? { name, installed: false } : { name, installed: true, path };
}

function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
}
