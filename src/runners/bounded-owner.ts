import { spawn } from 'node:child_process';
import type { EventEmitter } from 'node:events';
import { closeSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export interface CommandRequest {
  readonly command: string;
  readonly args?: readonly string[] | undefined;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}

export type CommandReport =
  | { readonly code: number | null; readonly signal: NodeJS.Signals | null }
  | { readonly error: string | null };

export interface OwnerHost {
  readonly control: EventEmitter & { readonly connected: boolean };
  readonly spawn: (request: CommandRequest) => EventEmitter;
  readonly releaseOutput: () => void;
  readonly report: (report: CommandReport) => void;
  readonly killGroup: () => void;
}

const GROUP_SIGNALS = ['SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGTERM', 'SIGALRM', 'SIGUSR1', 'SIGUSR2'] as const;

export function ownCommand(host: OwnerHost): void {
  const { control } = host;
  if (!control.connected) return;
  for (const signal of GROUP_SIGNALS) control.on(signal, () => undefined);
  control.on('disconnect', () => { host.killGroup(); });
  control.once('message', (request: CommandRequest) => {
    const fail = (error: unknown): void => {
      const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : null;
      host.report({ error: code });
    };
    try {
      const command = host.spawn(request);
      command.on('error', fail);
      command.on('exit', (code: number | null, signal: NodeJS.Signals | null) => { host.report({ code, signal }); });
      host.releaseOutput();
    } catch (error) {
      fail(error);
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  ownCommand({
    control: process,
    spawn: ({ command, args, cwd, env }) => spawn(command, [...(args ?? [])], {
      cwd, env, shell: args === undefined, stdio: ['inherit', 3, 4],
    }),
    releaseOutput: () => {
      closeSync(3);
      closeSync(4);
    },
    report: (report) => { process.send?.(report, undefined, undefined, () => undefined); },
    killGroup: () => { process.kill(-process.pid, 'SIGKILL'); },
  });
}
