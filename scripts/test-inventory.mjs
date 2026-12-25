import { globSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { resolve, sep } from 'node:path';

export const phase5File = 'dist/phase5-mutants.test.js';

const isFile = (path) => stat(path).then((entry) => entry.isFile(), () => false);

export function gitPaths([command, ...args], git) {
  return git([command, '-z', ...args]).split('\0').filter(Boolean);
}

function runnerMatches(pattern, root) {
  return globSync(pattern, { cwd: root, exclude: (name) => name === 'node_modules' })
    .map((match) => match.split(sep).join('/'));
}

function selectsOnlyItself(file, root) {
  if (!/[*?[{(\\]|node_modules/.test(file)) return true;
  const matches = runnerMatches(file, root);
  return matches.length === 1 && matches[0] === file;
}

async function selectsFile(selection, root) {
  if (await isFile(resolve(root, selection))) return selectsOnlyItself(selection, root);
  if (!/[*?[{(]/.test(selection)) return false;
  for (const match of runnerMatches(selection, root)) {
    if (await isFile(resolve(root, match))) return true;
  }
  return false;
}

export async function inexactTests(targets, root) {
  const inexact = [];
  for (const file of targets) {
    if (!selectsOnlyItself(file, root) && await isFile(resolve(root, file))) inexact.push(file);
  }
  return inexact;
}

export async function missingTests({ explicit, changed, inventory }, root) {
  if (explicit.length > 0) {
    const found = await Promise.all(explicit.map((selection) => selectsFile(selection, root)));
    return explicit.filter((_, index) => !found[index]);
  }
  if (!inventory.includes(phase5File)) return [phase5File];
  const normalized = new Set(inventory.map((file) => file.normalize()));
  const isCompiled = async (file) => inventory.includes(file)
    || (normalized.has(file.normalize()) && await isFile(resolve(root, file)));
  const missing = [];
  for (const file of changed) {
    if (!/^src\/.*\.test\.ts$/s.test(file)) continue;
    const compiled = file.replace(/^src\/(.*)\.ts$/s, 'dist/$1.js');
    if (!await isCompiled(compiled) && await isFile(resolve(root, file))) missing.push(compiled);
  }
  return missing;
}
