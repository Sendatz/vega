import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { BUNDLED_SKILLS } from './skill-ecosystem.js';

type FileDigest = readonly [string, string];

export async function measureBundledSkills(packageRoot: string): Promise<{ readonly sha256: string; readonly files: number } | null> {
  try {
    const root = await realpath(packageRoot);
    const skillsRoot = join(root, 'skills');
    const skillsStat = await lstat(skillsRoot);
    if (!skillsStat.isDirectory()) return null;
    await readdir(skillsRoot);

    const files: FileDigest[] = [];
    for (const skill of BUNDLED_SKILLS) {
      const skillRoot = join(skillsRoot, skill);
      const skillStat = await lstat(skillRoot);
      if (!skillStat.isDirectory()) return null;
      await collectSkillFiles(skillsRoot, skillRoot, skill, files);
    }

    const manifest = JSON.stringify(files.sort(([left], [right]) => comparePaths(left, right)));
    return { sha256: createHash('sha256').update(manifest, 'utf8').digest('hex'), files: files.length };
  } catch {
    return null;
  }
}

async function collectSkillFiles(skillsRoot: string, directory: string, skill: string, files: FileDigest[]): Promise<void> {
  const entries = await readdir(directory);
  for (const name of entries) {
    const path = join(directory, name);
    const stat = await lstat(path);
    if (stat.isDirectory()) {
      await collectSkillFiles(skillsRoot, path, skill, files);
      continue;
    }
    if (!stat.isFile()) throw new Error('Bundle entry is not a regular file');
    const contents = await readFile(path);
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
