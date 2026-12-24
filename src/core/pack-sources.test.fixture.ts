import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';

// CreateProcess resolves only tar.exe, so on Windows tar.cmd just hides the system tar and a preload launches the recorder.
export function installTarRecorder(root: string, forbidden: readonly string[]) {
  const windows = process.platform === 'win32';
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const path = bin + delimiter + (process.env['PATH'] ?? '');
  const log = join(root, 'tar-calls');
  const realTar = windows
    ? join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'tar.exe')
    : execFileSync('/bin/sh', ['-c', 'command -v tar'], { encoding: 'utf8' }).trim();
  const recorder = join(root, 'recorder.cjs');
  writeFileSync(recorder, `
    const args = process.argv.slice(2);
    const seen = ${JSON.stringify(forbidden)}.filter((name) => Object.hasOwn(process.env, name));
    if (process.env.PATH !== ${JSON.stringify(path)}) seen.push('PATH-changed');
    require('node:fs').appendFileSync(${JSON.stringify(log)}, [args[0], ...seen].join(' ') + '\\n');
    process.exitCode = require('node:child_process').spawnSync(${JSON.stringify(realTar)}, args, { stdio: 'inherit' }).status ?? 1;
  `);
  writeFileSync(join(bin, windows ? 'tar.cmd' : 'tar'), `#!/bin/sh\nexec "${process.execPath}" "${recorder}" "$@"\n`, { mode: 0o700 });
  if (!windows) return { path, log, nodeArgs: [] };
  const preload = join(root, 'preload.cjs');
  writeFileSync(preload, `
    const childProcess = require('node:child_process');
    const { promisify } = require('node:util');
    const run = promisify(childProcess.execFile);
    childProcess.execFile = Object.assign(() => { throw new Error('unexpected callback launch'); }, {
      [promisify.custom]: (file, args, options) => file === 'tar'
        ? run(process.execPath, [${JSON.stringify(recorder)}, ...args], options)
        : run(file, args, options),
    });
    require('node:module').syncBuiltinESMExports();
  `);
  return { path, log, nodeArgs: ['--require', preload] };
}
