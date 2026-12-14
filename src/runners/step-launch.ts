import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';

export type StepLaunch =
  | { ok: true; child: ChildProcessByStdio<null, Readable, Readable> }
  | { ok: false; error: Error };

export function launchStep(command: string, cwd: string, env: NodeJS.ProcessEnv): StepLaunch {
  try {
    const child = spawn(command, {
      cwd,
      env: { NODE_V8_COVERAGE: undefined, ...env },
      shell: true,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (child.stdout && child.stderr) return { ok: true, child };
    child.on('error', () => undefined);
    return { ok: false, error: new Error('Step launch produced no output streams') };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error : new Error(String(error)) };
  }
}
