import { glob, stat } from 'node:fs/promises';
import { resolve, sep } from 'node:path';

export const phase5File = 'dist/phase5-mutants.test.js';

const isFile = (path) => stat(path).then((entry) => entry.isFile(), () => false);

async function selectsFile(selection, root) {
  const literal = await isFile(resolve(root, selection));
  if (!/[*?[{(]/.test(selection)) return literal;
  for await (const match of glob(selection, { cwd: root, exclude: (name) => name === 'node_modules' })) {
    if (literal ? match.split(sep).join('/') === selection : await isFile(resolve(root, match))) return true;
  }
  return false;
}

export async function missingTests({ explicit, changed, inventory }, root) {
  if (explicit.length > 0) {
    const found = await Promise.all(explicit.map((selection) => selectsFile(selection, root)));
    return explicit.filter((_, index) => !found[index]);
  }
  if (!inventory.includes(phase5File)) return [phase5File];
  const missing = [];
  for (const file of changed) {
    if (!/^src\/.*\.test\.ts$/.test(file)) continue;
    const compiled = file.replace(/^src\/(.*)\.ts$/, 'dist/$1.js');
    if (!inventory.includes(compiled) && await isFile(resolve(root, file))) missing.push(compiled);
  }
  return missing;
}
