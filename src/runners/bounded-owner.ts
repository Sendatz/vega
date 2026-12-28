import { spawn, type SpawnOptions } from 'node:child_process';
import type { EventEmitter } from 'node:events';
import { closeSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export interface CommandRequest {
  readonly command: string;
  readonly args?: readonly string[] | undefined;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly stdin?: 'ignore' | undefined;
}

export type CommandReport =
  | { readonly code: number | null; readonly signal: NodeJS.Signals | null }
  | { readonly error: string | null };

export interface OwnerHost {
  readonly control: EventEmitter & { readonly connected: boolean };
  readonly spawn: (request: CommandRequest) => EventEmitter & { readonly pid?: number | undefined };
  readonly releaseOutput: () => void;
  readonly report: (report: CommandReport) => void;
  readonly kill: (target: number) => void;
  readonly killGroup: () => void;
}

const GROUP_SIGNALS = ['SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGTERM', 'SIGALRM', 'SIGUSR1', 'SIGUSR2'] as const;

export function commandSpawnOptions({ args, cwd, env, stdin }: CommandRequest): SpawnOptions {
  return { cwd, env, shell: args === undefined, stdio: [stdin === 'ignore' ? 'ignore' : 'inherit', 3, 4] };
}

export function ownCommand(host: OwnerHost): void {
  const { control } = host;
  if (!control.connected) return;
  for (const signal of GROUP_SIGNALS) control.on(signal, () => undefined);
  let unreapedPid: number | undefined;
  control.on('disconnect', () => {
    if (unreapedPid !== undefined && unreapedPid > 1) {
      for (const target of [unreapedPid, -unreapedPid]) {
        try { host.kill(target); } catch {}
      }
    }
    host.killGroup();
  });
  control.once('message', (request: CommandRequest) => {
    const fail = (error: unknown): void => {
      const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : null;
      host.report({ error: code });
    };
    try {
      const command = host.spawn(request);
      unreapedPid = command.pid;
      command.on('error', (error: unknown) => {
        unreapedPid = undefined;
        fail(error);
      });
      command.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
        unreapedPid = undefined;
        host.report({ code, signal });
      });
      host.releaseOutput();
    } catch (error) {
      fail(error);
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  ownCommand({
    control: process,
    spawn: (request) => spawn(request.command, [...(request.args ?? [])], commandSpawnOptions(request)),
    releaseOutput: () => {
      closeSync(3);
      closeSync(4);
    },
    report: (report) => { process.send?.(report, undefined, undefined, () => undefined); },
    kill: (target) => { process.kill(target, 'SIGKILL'); },
    killGroup: () => { process.kill(-process.pid, 'SIGKILL'); },
  });
}
