import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cliVersion, runCli, type CliIO } from './cli-main.js';

export { cliVersion, runCli, type CliIO };

const svegaRoot = fileURLToPath(new URL('../', import.meta.url));

function isEntrypoint(entrypoint: string | undefined): boolean {
  if (entrypoint === undefined) return false;
  try {
    const path = realpathSync(entrypoint);
    return path === fileURLToPath(import.meta.url) || path === resolve(svegaRoot, 'bin/svega');
  } catch {
    return false;
  }
}

if (isEntrypoint(process.argv[1])) process.exitCode = await runCli(process.argv.slice(2));
