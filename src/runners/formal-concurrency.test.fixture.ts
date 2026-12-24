import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

export async function fixture(t: TestContext, args: readonly string[] = []) {
  const root = await mkdtemp(join(tmpdir(), 'svega-formal-endpoint-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const worktreeRoot = join(root, 'worktree');
  await mkdir(worktreeRoot);
  await writeFile(join(worktreeRoot, 'model.qnt'), '');
  await writeFile(join(worktreeRoot, 'model.broken.qnt'), '');
  await writeFile(join(worktreeRoot, 'manifest.json'), JSON.stringify([
    { id: 'model', file: 'model.qnt', invariant: 'safe', args },
  ]));
  const log = join(root, 'calls');
  const windows = process.platform === 'win32';
  const script = join(root, windows ? 'quint.mjs' : 'quint');
  const quintBin = windows ? join(root, 'quint.cmd') : script;
  if (windows) await writeFile(quintBin, '@ECHO off\r\nSET "_prog=node"\r\n"%_prog%" "%dp0%\\quint.mjs" %*\r\n');
  await writeFile(script, `#!${process.execPath}
const argv = process.argv.slice(2);
process.getBuiltinModule('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(argv) + '\\n');
const broken = argv[1].endsWith('.broken.qnt');
process.stdout.write(broken ? '[violation] Found an issue' : '[ok] No violation found');
process.exitCode = broken ? 1 : 0;
`, { mode: 0o700 });
  return {
    options: {
      worktreeRoot, formalDirs: ['.'], quintBin, verifyMutants: true,
      env: { ...process.env, SVEGA_CACHE_DIR: join(root, 'cache') },
    },
    calls: async (): Promise<string[][]> => (await readFile(log, 'utf8')).trim().split('\n')
      .map((line) => JSON.parse(line) as string[]),
  };
}

export function endpoints(calls: readonly (readonly string[])[]): (string | undefined)[] {
  return calls.map((argv) => {
    const index = argv.indexOf('--server-endpoint');
    return index < 0 ? undefined : argv[index + 1];
  });
}
