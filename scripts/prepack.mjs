import { execFileSync } from 'node:child_process';
import { existsSync, globSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function compilerArgs(root) {
  return globSync('dist/**/*.test.js', { cwd: root }).length > 0 ? [] : ['-p', 'tsconfig.pack.json'];
}

const entry = process.argv[1];
if (entry !== undefined && existsSync(entry) && realpathSync(entry) === import.meta.filename) {
  const compiler = fileURLToPath(import.meta.resolve('typescript/bin/tsc'));
  execFileSync(process.execPath, [compiler, ...compilerArgs(process.cwd())], { stdio: 'inherit' });
}
