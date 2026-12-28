import { EventEmitter } from 'node:events';
import { resolve } from 'node:path';
import { createFrameReader, encodeRequest, type RelayFrame, type RelayRequest } from './windows-frames.js';
import { startWindowsJob } from './windows-job.js';

type Pipe = EventEmitter & { destroy(): unknown };

export type JobSupervisor = EventEmitter & {
  readonly pid?: number | undefined;
  readonly stdin?: (Pipe & { write(line: string): unknown }) | null;
  readonly stdout?: Pipe | null;
  readonly stderr?: Pipe | null;
  kill(signal: NodeJS.Signals): boolean;
  unref(): void;
};

export interface OwnedJob {
  readonly child: JobSupervisor;
  readonly retireScratch: () => void;
}

type TerminalFrame = Exclude<RelayFrame, { readonly type: 'ready' | 'output' }>;

const HOST_FALLBACKS = ['PATH', 'TEMP', 'TMP'] as const;

const ignore = (): void => undefined;

function commandEnv(env: NodeJS.ProcessEnv, hostEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const given = new Set(Object.keys(env).filter((name) => env[name] !== undefined).map((name) => name.toUpperCase()));
  const missing = HOST_FALLBACKS.filter((name) => !given.has(name));
  return { ...env, ...Object.fromEntries(missing.map((name) => [name, hostEnv[name]])) };
}

function safeCode(code: unknown): string | undefined {
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(code) ? code : undefined;
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error ? safeCode(error.code) : undefined;
}

function jobFailure(stage: 'START' | 'LOST' | 'PROTOCOL' | 'OUTPUT', detail?: string | number): Error {
  const code = detail === undefined ? `WINDOWS_JOB_${stage}` : `WINDOWS_JOB_${stage}_${detail}`;
  return Object.assign(new Error('The Windows command supervisor failed'), { code });
}

function startJob(launch: () => OwnedJob): OwnedJob {
  try {
    return launch();
  } catch (error) {
    throw jobFailure('START', errorCode(error));
  }
}

function outputOf(source: Pipe | null | undefined) {
  return Object.assign(new EventEmitter(), { destroy: (): void => { source?.destroy(); } });
}

export function spawnOwned(
  { command, args, cwd, env, windowsVerbatimArguments, stdin }: RelayRequest,
  launch: () => OwnedJob = startWindowsJob,
  hostEnv: NodeJS.ProcessEnv = process.env,
) {
  const request = encodeRequest({
    command, args, cwd: resolve(cwd), env: commandEnv(env, hostEnv), windowsVerbatimArguments, stdin,
  });
  const { child: supervisor, retireScratch } = startJob(launch);
  const reader = createFrameReader();
  let ready = false;
  let stopped = false;
  let failed = false;
  let closed = false;
  let ended: TerminalFrame | undefined;
  const child = Object.assign(new EventEmitter(), {
    pid: supervisor.pid,
    stdin: supervisor.stdin ?? null,
    stdout: outputOf(supervisor.stdout),
    stderr: outputOf(supervisor.stderr),
    kill: (): boolean => {
      stopped = true;
      return supervisor.kill('SIGKILL');
    },
    unref: (): void => { supervisor.unref(); },
  });
  const fail = (error: Error): void => {
    if (failed || closed) return;
    failed = true;
    child.emit('error', error);
  };
  const failSupervisor = (detail: string | number | undefined): void => {
    fail(jobFailure(ready ? 'LOST' : 'START', detail));
  };
  const accept = (frame: RelayFrame): void => {
    if (frame.type === 'output') {
      child[frame.channel].emit('data', frame.data);
    } else if (frame.type === 'ready') {
      ready = true;
      retireScratch();
      if (!stopped) supervisor.stdin?.write(request);
    } else {
      ended = frame;
    }
  };

  supervisor.stdin?.on('error', ignore);
  supervisor.stderr?.on('error', ignore);
  supervisor.stderr?.on('data', ignore);
  supervisor.stdout?.on('error', () => { fail(jobFailure('OUTPUT')); });
  supervisor.stdout?.on('data', (chunk: Buffer) => {
    let frames: RelayFrame[];
    try {
      frames = reader.push(chunk);
    } catch {
      fail(jobFailure('PROTOCOL'));
      return;
    }
    for (const frame of frames) accept(frame);
  });
  supervisor.on('error', (error: unknown) => { failSupervisor(errorCode(error)); });
  supervisor.on('exit', (code: number | null, signal: NodeJS.Signals | null) => { child.emit('exit', code, signal); });
  supervisor.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
    if (code !== 0) failSupervisor(signal ?? code ?? undefined);
    try {
      reader.end();
    } catch {
      fail(jobFailure('PROTOCOL'));
    }
    if (ended?.type === 'error') {
      fail(Object.assign(new Error('Command could not start'), { code: safeCode(ended.code) }));
    }
    closed = true;
    const result = failed ? undefined : ended;
    child.emit('close', result?.type === 'exit' ? result.code : null, result?.type === 'signal' ? result.signal : null);
  });
  return child;
}
