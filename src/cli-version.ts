import { readFileSync } from 'node:fs';

export type Output = ((data: string) => void) | { readonly write: (data: string) => unknown };

export function cliVersion(): string {
  const manifest: unknown = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  if (typeof manifest !== 'object' || !manifest || !('version' in manifest)
    || typeof manifest.version !== 'string') throw new Error('Missing package version');
  return manifest.version;
}

export function write(output: Output, data: string): void {
  if (typeof output === 'function') output(data + '\n');
  else output.write(data + '\n');
}

export function splitCommand(argv: readonly string[]) {
  let index = 0;
  while (index < argv.length) {
    const value = argv[index];
    if (value === undefined) break;
    if (value === '--cwd' || value === '--home') index += 2;
    else if (value === '--json' || /^--(?:cwd|home)=/.test(value)) index++;
    else break;
  }
  return { command: argv[index], args: [...argv.slice(0, index), ...argv.slice(index + 1)] };
}

export function versionText(command: string | undefined, args: readonly string[]) {
  if (command !== '--version' && command !== '-v') return undefined;
  const version = cliVersion();
  return args.includes('--json') ? JSON.stringify({ version }) : `svega ${version}`;
}
