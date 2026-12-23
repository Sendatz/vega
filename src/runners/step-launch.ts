import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import { types } from 'node:util';

export type StepLaunch =
  | { ok: true; child: ChildProcessByStdio<null, Readable, Readable> }
  | { ok: false; error: Error };

export function launchStep(command: string, cwd: string, env: NodeJS.ProcessEnv): StepLaunch {
  try {
    const childEnv = { NODE_V8_COVERAGE: undefined, ...env };
    Object.setPrototypeOf(childEnv, null);
    const child = spawn(command, {
      cwd,
      env: childEnv,
      shell: true,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (child.stdout && child.stderr) return { ok: true, child };
    child.on('error', () => undefined);
    return { ok: false, error: new Error('Step launch produced no output streams') };
  } catch (error) {
    return {
      ok: false,
      error: types.isNativeError(error) ? error : new Error('Step launch failed with a non-Error value'),
    };
  }
}
