import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CommandReport, CommandRequest } from './bounded-owner.js';

type OwnerStream = EventEmitter & { destroy(): unknown };

export interface OwnerProcess extends EventEmitter {
  readonly pid?: number | undefined;
  readonly stdio: readonly (OwnerStream | null | undefined)[];
  readonly connected: boolean;
  send(message: object, done: (error: Error | null) => void): boolean;
  disconnect(): void;
  unref(): void;
}

const launchOwner = (): OwnerProcess =>
  spawn(process.execPath, [fileURLToPath(new URL('./bounded-owner.js', import.meta.url))], {
    cwd: '/', env: {}, detached: true, stdio: ['pipe', 'ignore', 'ignore', 'pipe', 'pipe', 'ipc'],
  });

export function spawnOwned(
  { command, args, cwd, env, stdin: commandInput }: CommandRequest,
  launch: () => OwnerProcess = launchOwner,
) {
  const message: CommandRequest = {
    command, args, cwd: resolve(cwd), env, ...(commandInput === undefined ? {} : { stdin: commandInput }),
  };
  const owner = launch();
  const release = (): void => {
    if (owner.connected) owner.disconnect();
  };
  const [stdin, , , stdout, stderr] = owner.stdio ?? [];
  const child = Object.assign(new EventEmitter(), {
    pid: owner.pid,
    stdin: stdin ?? null,
    stdout: stdout ?? null,
    stderr: stderr ?? null,
    kill: (): boolean => {
      release();
      return true;
    },
    unref: (): void => {
      release();
      owner.unref();
    },
  });
  let openOutputs = 2;
  let ended: readonly [number | null, NodeJS.Signals | null] | undefined;
  let exited: { readonly signal: NodeJS.Signals | null } | undefined;
  let closed = false;
  const fail = (error: Error): void => {
    if (!closed) child.emit('error', error);
  };
  const close = (signal: NodeJS.Signals | null): void => {
    if (closed) return;
    if (ended === undefined && signal === null) fail(new Error('Command owner ended without a result'));
    closed = true;
    child.emit('close', ...(ended ?? [null, signal]));
  };
  // Node omits the owner's close event after an explicit IPC disconnect.
  const advance = (): void => {
    if (openOutputs > 0) return;
    if (ended !== undefined) release();
    if (exited !== undefined) close(exited.signal);
  };

  for (const stream of [stdout, stderr]) {
    stream?.on('close', () => {
      openOutputs -= 1;
      advance();
    });
  }
  owner.on('message', (report: CommandReport) => {
    if ('error' in report) {
      fail(Object.assign(new Error('Command could not start'), { code: report.error }));
      return;
    }
    ended = [report.code, report.signal];
    advance();
  });
  owner.on('error', fail);
  owner.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
    child.emit('exit', code, signal);
    exited = { signal };
    advance();
  });
  owner.on('close', (_code: number | null, signal: NodeJS.Signals | null) => { close(signal); });
  if (owner.pid !== undefined) {
    owner.send(message, (error) => {
      if (error === null) return;
      release();
      fail(error);
    });
  }
  return child;
}
