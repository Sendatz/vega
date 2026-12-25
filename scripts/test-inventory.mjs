import { globSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';

export const phase5File = 'dist/phase5-mutants.test.js';

const isFile = (path) => stat(path).then((entry) => entry.isFile(), () => false);

const compiledTest = (source) => source.replace(/^src\/(.*)\.ts$/s, 'dist/$1.js');

const isAbsent = (error) => error.code === 'ENOENT' || error.code === 'ENOTDIR';

const unreadable = (path, error) => new Error(`cannot read ${path}: ${error.message}`, { cause: error });

export async function isSamePath(left, right) {
  const [a, b] = await Promise.all([left, right].map((path) => (
    stat(path, { bigint: true }).catch((error) => {
      if (isAbsent(error)) return undefined;
      throw unreadable(path, error);
    })
  )));
  return a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino;
}

async function requireReadableFolders(folder) {
  const entries = await readdir(folder, { withFileTypes: true }).catch((error) => {
    if (isAbsent(error)) return [];
    throw unreadable(folder, error);
  });
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name !== 'node_modules') {
      await requireReadableFolders(join(folder, entry.name));
    }
  }
}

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

export async function unpairedTests(inventory, root) {
  const extra = new Set(inventory);
  const unmatched = [];
  await requireReadableFolders(resolve(root, 'src'));
  for (const source of runnerMatches('src/**/*.test.ts', root)) {
    const path = resolve(root, source);
    const entry = await stat(path).catch((error) => { throw unreadable(path, error); });
    if (!entry.isFile()) continue;
    const compiled = compiledTest(source);
    if (!extra.delete(compiled)) unmatched.push(compiled);
  }
  const missing = [];
  for (const file of unmatched.sort()) {
    const stored = [...extra].find((entry) => entry.normalize() === file.normalize());
    if (stored !== undefined && await isSamePath(resolve(root, stored), resolve(root, file))) {
      extra.delete(stored);
    } else {
      missing.push(file);
    }
  }
  return { missing, extra: [...extra] };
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
    const compiled = compiledTest(file);
    if (!await isCompiled(compiled) && await isFile(resolve(root, file))) missing.push(compiled);
  }
  return missing;
}
