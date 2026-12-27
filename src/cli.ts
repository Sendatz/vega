import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CliIO } from './cli-main.js';
import { cliVersion, splitCommand, versionText, write } from './cli-version.js';

export { cliVersion, type CliIO };

export async function runCli(argv: readonly string[], io: CliIO = {}): Promise<number> {
  try {
    const { command, args } = splitCommand(argv);
    const version = versionText(command, args);
    if (version !== undefined) {
      write(io.stdout ?? process.stdout, version);
      return 0;
    }
    if (command === '--help' || command === '-h') {
      const { renderHelp } = await import('./cli-help.js');
      write(io.stdout ?? process.stdout, renderHelp(args));
      return 0;
    }
  } catch (error) {
    write(io.stderr ?? process.stderr, `svega: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  const main = await import('./cli-main.js');
  return main.runCli(argv, io);
}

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
