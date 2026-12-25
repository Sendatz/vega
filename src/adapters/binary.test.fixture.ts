import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { linkNodeExecutable } from '../node-executable.test.fixture.js';

export function svegaBinary(t: { after(fn: () => void): void }, home: string): string {
  const script = join(process.cwd(), 'bin', 'svega');
  if (process.platform !== 'win32') return script;
  const preload = join(home, 'svega-preload.cjs');
  writeFileSync(preload, `const { basename } = require('node:path');
if (basename(process.execPath) === 'svega.exe') {
  const env = { ...process.env, NODE_OPTIONS: '' };
  const argv = [${JSON.stringify(script)}, basename(process.argv[1]), ...process.argv.slice(2)];
  process.exit(require('node:child_process').spawnSync(${JSON.stringify(process.execPath)}, argv, { env, stdio: 'inherit' }).status ?? 1);
}
`);
  const binary = join(home, 'svega.exe');
  linkNodeExecutable(binary);
  const previous = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`;
  t.after(() => {
    if (previous === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = previous;
  });
  return binary;
}
