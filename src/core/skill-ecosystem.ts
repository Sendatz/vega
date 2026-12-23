import { readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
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
const pstackSkills = ['poteto-mode', 'architect', 'blast-radius', 'tdd', 'interrogate', 'arena', 'no-comments', 'correct'];
const companionSkills = ['orca-cli', 'orchestration', 'figma-design-to-code', 'notion-spec-to-implementation'];
const defaultSvegaRoot = resolve(fileURLToPath(new URL('../../', import.meta.url)));
let cachedDefaultBundledSkills: readonly SkillStatus[] | undefined;

export function discoverSkillEcosystem(options: {
  readonly homeDir?: string;
  readonly svegaRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
} = {}): SkillEcosystemReport {
  const env = options.env ?? process.env;
  const home = resolve(options.homeDir ?? (env.HOME || homedir()));
  const svegaRoot = resolve(options.svegaRoot ?? fileURLToPath(new URL('../../', import.meta.url)));
  const dirEntries = new Map<string, ReadonlySet<string> | undefined>();
  const entriesOf = (dir: string): ReadonlySet<string> | undefined => {
    if (dirEntries.has(dir)) return dirEntries.get(dir);
    const entries = readDirEntries(dir);
    dirEntries.set(dir, entries);
    return entries;
  };
  const pluginRoots = [join(home, '.gemini/config/plugins/pstack'), join(home, '.cursor/plugins/pstack')];
  const looseSkills = [join(home, '.agents/skills'), join(home, '.claude/skills')];
  const pstackPluginSkillDirs = pluginRoots
    .filter((root) => entriesOf(root)?.has('skills') !== false)
    .map((root) => join(root, 'skills'));
  const pstackDirs = [...pstackPluginSkillDirs, ...looseSkills];
  const companionDirs = [...looseSkills, join(home, '.cursor/skills'), join(home, '.gemini/skills')];

  const pstack = pstackSkills.map((name) => findSkill(name, pstackDirs, entriesOf));
  const pstackSkillPath = pstack.find(({ name }) => name === 'poteto-mode')?.path;
  const pstackAdapterPath = pluginRoots
    .filter((root) => entriesOf(root)?.has('docs') !== false)
    .map((root) => join(root, 'docs/harness/claude-code.md'))
    .find(isFile);
  const bundled = svegaRoot === defaultSvegaRoot
    ? (cachedDefaultBundledSkills
      ?? (cachedDefaultBundledSkills = BUNDLED_SKILLS.map((name) => findSkill(name, [join(svegaRoot, 'skills')], entriesOf))))
    : BUNDLED_SKILLS.map((name) => findSkill(name, [join(svegaRoot, 'skills')], entriesOf));
  return {
    bundled,
    pstack,
    companions: companionSkills.map((name) => findSkill(name, companionDirs, entriesOf)),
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
  return `  ${skill.name} — ${skill.installed ? skill.path.replaceAll(sep, '/') : 'missing'}`;
}

function readDirEntries(dir: string): ReadonlySet<string> | undefined {
  try {
    return new Set(readdirSync(dir));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return new Set();
    return undefined;
  }
}

function findSkill(
  name: string,
  roots: readonly string[],
  entriesOf: (dir: string) => ReadonlySet<string> | undefined,
): SkillStatus {
  for (const root of roots) {
    const entries = entriesOf(root);
    if (entries !== undefined && !entries.has(name)) continue;
    const candidate = join(root, name, 'SKILL.md');
    if (isFile(candidate)) return { name, installed: true, path: candidate };
  }
  return { name, installed: false };
}

function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
}
