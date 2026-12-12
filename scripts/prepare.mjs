import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';

if (process.env.npm_command !== 'pack' || !existsSync('dist/cli.js')) {
  execSync('npm run build', { stdio: 'inherit' });
}
