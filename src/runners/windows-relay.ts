import { spawn, type SpawnOptions } from 'node:child_process';
import type { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createRequestReader, encodeFrame, OUTPUT_BYTES, type RelayFrame, type RelayRequest } from './windows-frames.js';

type RelaySource = EventEmitter & { pause(): unknown; resume(): unknown };

export type RelayCommand = EventEmitter & {
  readonly stdout?: RelaySource | null;
  readonly stderr?: RelaySource | null;
};

export interface RelayHost {
  readonly input: EventEmitter;
  readonly output: EventEmitter & { write(line: string, done?: (error?: Error | null) => void): boolean };
  readonly launch: (request: RelayRequest) => RelayCommand;
  readonly stop: (exitCode: number) => void;
}

export function relaySpawnOptions(
  { args, cwd, env, windowsVerbatimArguments = false, stdin }: RelayRequest,
): SpawnOptions {
  const options: SpawnOptions = { cwd, env, windowsVerbatimArguments, windowsHide: true, shell: args === undefined };
  return stdin === 'ignore' ? { ...options, stdio: ['ignore', 'pipe', 'pipe'] } : options;
}

export function serveRelay({ input, output, launch, stop }: RelayHost): void {
  const requests = createRequestReader();
  let settled = false;
  const abort = (): void => { stop(1); };
  const finish = (frame: RelayFrame): void => {
    if (settled) return;
    settled = true;
    output.write(encodeFrame(frame), (error) => { stop(error ? 1 : 0); });
  };
  const fail = (error: unknown): void => {
    const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : null;
    finish({ type: 'error', code });
  };
  const run = (request: RelayRequest): void => {
    let command: RelayCommand;
    try {
      command = launch(request);
    } catch (error) {
      fail(error);
      return;
    }
    for (const channel of ['stdout', 'stderr'] as const) {
      const source = command[channel];
      source?.on('error', abort);
      source?.on('data', (chunk: Buffer) => {
        let flowing = true;
        for (let start = 0; start < chunk.length; start += OUTPUT_BYTES) {
          flowing = output.write(encodeFrame({ type: 'output', channel, data: chunk.subarray(start, start + OUTPUT_BYTES) }));
        }
        if (flowing) return;
        command.stdout?.pause();
        command.stderr?.pause();
      });
    }
    output.on('drain', () => {
      command.stdout?.resume();
      command.stderr?.resume();
    });
    command.on('error', fail);
    command.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      if (code !== null) finish({ type: 'exit', code });
      else if (signal !== null) finish({ type: 'signal', signal });
      else abort();
    });
  };

  output.on('error', abort);
  input.on('error', abort);
  input.on('end', abort);
  input.on('data', (chunk: Buffer) => {
    let request: RelayRequest | undefined;
    try {
      request = requests.push(chunk);
    } catch {
      abort();
      return;
    }
    if (request !== undefined) run(request);
  });
  output.write(encodeFrame({ type: 'ready' }));
}

if (process.argv.length === 3 && process.argv[2] === '--serve' && process.argv[1] === fileURLToPath(import.meta.url)) {
  serveRelay({
    input: process.stdin,
    output: process.stdout,
    launch: (request) => spawn(request.command, [...(request.args ?? [])], relaySpawnOptions(request)),
    stop: (exitCode) => { process.exit(exitCode); },
  });
}
