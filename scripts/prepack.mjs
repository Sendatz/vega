import { existsSync, globSync, realpathSync } from 'node:fs';
import { execNpm } from './npm-exec.mjs';

export function prepackScript(root) {
  return globSync('dist/**/*.test.js', { cwd: root }).length > 0 ? 'build' : 'build:pack';
}

const entry = process.argv[1];
if (entry !== undefined && existsSync(entry) && realpathSync(entry) === import.meta.filename) {
  execNpm(['run', prepackScript(process.cwd())], { stdio: 'inherit' });
}
