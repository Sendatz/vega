import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, realpathSync, type Dirent } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUNDLED_SKILLS } from './skill-ecosystem.js';

type FileDigest = readonly [string, string];

const selfPackageRoot = (() => {
  try {
    return realpathSync(fileURLToPath(new URL('../..', import.meta.url)));
  } catch {
    return undefined;
  }
})();
let cachedSelfBundledSkills: { readonly sha256: string; readonly files: number } | null | undefined;

function classifyDirent(entry: Dirent, fullPath: string): 'dir' | 'file' | 'other' {
  if (entry.isDirectory()) return 'dir';
  if (entry.isFile()) return 'file';
  if (
    entry.isSymbolicLink()
    || entry.isSocket()
    || entry.isFIFO()
    || entry.isBlockDevice()
    || entry.isCharacterDevice()
  ) {
    return 'other';
  }
  const st = lstatSync(fullPath);
  if (st.isDirectory()) return 'dir';
  if (st.isFile()) return 'file';
  return 'other';
}

export async function measureBundledSkills(packageRoot: string): Promise<{ readonly sha256: string; readonly files: number } | null> {
  try {
    const root = realpathSync(packageRoot);
    if (selfPackageRoot !== undefined && root === selfPackageRoot && cachedSelfBundledSkills !== undefined) {
      return cachedSelfBundledSkills;
    }
    const skillsRoot = join(root, 'skills');
    if (!lstatSync(skillsRoot).isDirectory()) return null;
    const topEntries = readdirSync(skillsRoot, { withFileTypes: true });
    const topByName = new Map<string, Dirent>(topEntries.map((entry) => [entry.name, entry]));

    const files: FileDigest[] = [];
    for (const skill of BUNDLED_SKILLS) {
      const topEntry = topByName.get(skill);
      const skillRoot = join(skillsRoot, skill);
      if (topEntry === undefined || classifyDirent(topEntry, skillRoot) !== 'dir') return null;
      collectSkillFiles(skillsRoot, skillRoot, skill, files);
    }

    const manifest = JSON.stringify(files.sort(([left], [right]) => comparePaths(left, right)));
    const measured = { sha256: createHash('sha256').update(manifest, 'utf8').digest('hex'), files: files.length };
    if (selfPackageRoot !== undefined && root === selfPackageRoot) {
      cachedSelfBundledSkills = measured;
    }
    return measured;
  } catch {
    return null;
  }
}

function collectSkillFiles(skillsRoot: string, directory: string, skill: string, files: FileDigest[]): void {
  const entries = readdirSync(directory, { withFileTypes: true });
  for (const entry of entries) {
    const path = join(directory, entry.name);
    const kind = classifyDirent(entry, path);
    if (kind === 'dir') {
      collectSkillFiles(skillsRoot, path, skill, files);
      continue;
    }
    if (kind !== 'file') throw new Error('Bundle entry is not a regular file');
    const contents = readFileSync(path);
    const relativePath = relative(skillsRoot, path).split(sep).join('/');
    if (relativePath === `${skill}/SKILL.md` && contents.length === 0) throw new Error('Skill entry is empty');
    files.push([relativePath, createHash('sha256').update(contents).digest('hex')]);
  }
  if (directory === join(skillsRoot, skill) && !files.some(([path]) => path === `${skill}/SKILL.md`)) {
    throw new Error('Skill entry is missing');
  }
}

function comparePaths(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
