import { spawn } from 'node:child_process';
import type { EventEmitter } from 'node:events';
import { killProcessTree, type OwnedProcess } from './process-tree.js';

export interface BoundedCommand {
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly maxBuffer: number;
  readonly windowsVerbatimArguments?: boolean;
  readonly stdin?: 'ignore';
}

export type StopReason = 'timeout' | 'overflow' | 'interrupt' | 'signal' | 'output' | 'launch';

export type BoundedResult = { readonly stdout: string; readonly stderr: string } & (
  | { readonly exitCode: number; readonly stopped?: never; readonly failure?: never }
  | { readonly exitCode: null; readonly stopped: StopReason; readonly failure: string }
);

type BoundedStream = EventEmitter & { destroy(): unknown };

export type BoundedChild = EventEmitter & OwnedProcess & {
  readonly stdin?: BoundedStream | null;
  readonly stdout?: BoundedStream | null;
  readonly stderr?: BoundedStream | null;
  unref(): void;
};

export interface BoundedHost {
  readonly prepare?: (() => Promise<void>) | undefined;
  readonly spawn: (request: BoundedCommand) => BoundedChild;
  readonly after: (ms: number, run: () => void) => () => void;
  readonly killTree: (child: OwnedProcess) => void;
  readonly onInterrupt: (run: (signal: NodeJS.Signals) => void) => () => void;
  readonly reraise: (signal: NodeJS.Signals) => void;
}

const DRAIN_MS = 2_000;
const MAX_TIMER_MS = 2_147_483_647;
const INTERRUPTS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

const onWindows = process.platform === 'win32';
let spawnOwned: typeof import('./bounded-posix.js').spawnOwned | undefined;

const systemHost: BoundedHost = {
  prepare: onWindows ? undefined : async () => {
    const posix: typeof import('./bounded-posix.js') = await import(new URL('./bounded-posix.js', import.meta.url).href);
    spawnOwned = posix.spawnOwned;
  },
  spawn: (request) => {
    if (spawnOwned !== undefined) return spawnOwned(request);
    if (!onWindows) throw new Error('The command owner is not loaded');
    const { command, args, cwd, env, windowsVerbatimArguments = false, stdin } = request;
    return spawn(command, [...(args ?? [])], {
      cwd, env, windowsVerbatimArguments, windowsHide: true, shell: args === undefined,
      stdio: stdin === 'ignore' ? ['ignore', 'pipe', 'pipe'] : 'pipe',
    });
  },
  after: (ms, run) => {
    const timer = setTimeout(run, ms);
    return () => { clearTimeout(timer); };
  },
  killTree: onWindows ? killProcessTree : (child) => { child.kill('SIGKILL'); },
  onInterrupt: (run) => {
    for (const signal of INTERRUPTS) process.on(signal, run);
    return () => { for (const signal of INTERRUPTS) process.off(signal, run); };
  },
  reraise: (signal) => {
    if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
  },
};

type InterruptGroup = { active: number; signal: NodeJS.Signals | undefined };
const interruptGroups = new WeakMap<BoundedHost, InterruptGroup>();

export function holdInterrupts(host: BoundedHost = systemHost): { readonly host: BoundedHost; readonly release: () => void } {
  const group: InterruptGroup = interruptGroups.get(host) ?? { active: 0, signal: undefined };
  let held: NodeJS.Signals | undefined;
  const stopListening = host.onInterrupt((signal) => {
    held ??= signal;
    group.signal ??= signal;
  });
  group.active += 1;
  interruptGroups.set(host, group);
  return {
    host: {
      spawn: (request) => {
        if (held !== undefined) throw Object.assign(new Error(`Interrupted by ${held}`), { code: held });
        return host.spawn(request);
      },
      after: (ms, run) => host.after(ms, run),
      killTree: (child) => { host.killTree(child); },
      onInterrupt: (run) => host.onInterrupt(run),
      reraise: () => undefined,
      prepare: host.prepare,
    },
    release: () => {
      group.active -= 1;
      if (group.active === 0) interruptGroups.delete(host);
      stopListening();
      if (group.active === 0 && group.signal !== undefined) host.reraise(group.signal);
    },
  };
}

function launchFailure(error: unknown): string {
  const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'unknown error';
  return `Command could not start (${code})`;
}

function launchFailed(error: unknown): BoundedResult {
  return { exitCode: null, stopped: 'launch', failure: launchFailure(error), stdout: '', stderr: '' };
}

export function runBounded(request: BoundedCommand, host: BoundedHost = systemHost): Promise<BoundedResult> {
  if (host.prepare === undefined) return supervise(request, host);
  return host.prepare().then(() => supervise(request, host), launchFailed);
}

function supervise(request: BoundedCommand, host: BoundedHost): Promise<BoundedResult> {
  const { timeoutMs, maxBuffer } = request;
  let child: BoundedChild;
  try {
    child = host.spawn(request);
  } catch (error) {
    return Promise.resolve(launchFailed(error));
  }
  return new Promise((resolve) => {
    const releases: (() => void)[] = [];
    const captured = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
    let first: { readonly stopped: StopReason; readonly failure: string } | undefined;
    let interruptedBy: NodeJS.Signals | undefined;
    let running = child.pid !== undefined;

    const listen = (source: EventEmitter, event: string, run: Parameters<EventEmitter['on']>[1]): void => {
      source.on(event, run);
      releases.push(() => { source.off(event, run); });
    };
    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
      for (const release of releases) release();
      child.on('error', () => undefined);
      for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.destroy();
      child.unref();
      const stdout = Buffer.concat(captured.stdout).toString('utf8');
      const stderr = Buffer.concat(captured.stderr).toString('utf8');
      if (first === undefined && code !== null) resolve({ exitCode: code, stdout, stderr });
      else resolve({ exitCode: null, ...(first ?? { stopped: 'signal', failure: `Command ended by ${signal}` }), stdout, stderr });
      if (interruptedBy !== undefined) host.reraise(interruptedBy);
    };
    const stop = (stopped: StopReason, failure: string): void => {
      if (first !== undefined) return;
      first = { stopped, failure };
      if (!running) {
        finish(null, null);
        return;
      }
      host.killTree(child);
      releases.push(host.after(DRAIN_MS, () => { finish(null, null); }));
    };

    for (const name of ['stdout', 'stderr'] as const) {
      const stream = child[name];
      if (!stream) continue;
      let room = maxBuffer;
      listen(stream, 'data', (chunk: Buffer) => {
        if (room > 0) captured[name].push(chunk.subarray(0, room));
        const overflowed = chunk.length > room;
        room = Math.max(0, room - chunk.length);
        if (overflowed) stop('overflow', `${name} exceeded ${maxBuffer} bytes`);
      });
      listen(stream, 'error', () => { stop('output', `Could not read ${name}`); });
    }
    listen(child, 'error', (error: unknown) => { stop('launch', launchFailure(error)); });
    listen(child, 'exit', () => { running = false; });
    listen(child, 'close', finish);
    releases.push(host.onInterrupt((signal) => {
      interruptedBy ??= signal;
      stop('interrupt', `Interrupted by ${signal}`);
    }));
    releases.push(host.after(Math.min(timeoutMs, MAX_TIMER_MS), () => { stop('timeout', `Timed out after ${timeoutMs}ms`); }));
  });
}
