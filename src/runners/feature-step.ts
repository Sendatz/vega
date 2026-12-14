import { createHash } from 'node:crypto';
import type { StepOutcome } from './service-outcome.js';
import { launchStep } from './step-launch.js';

export interface RunningStep {
  readonly done: Promise<StepOutcome>;
  readonly exited: () => boolean;
  readonly stop: () => Promise<StepOutcome>;
}

const TAIL_BYTES = 2_048;
const DRAIN_MS = 2_000;

function isErrno(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (error) {
    if (!isErrno(error, 'ESRCH') && !isErrno(error, 'EPERM')) throw error;
  }
}

function diagnosticField(error: NodeJS.ErrnoException, field: 'message' | 'code'): string {
  try {
    const value = error[field];
    return typeof value === 'string' ? value : '';
  } catch {
    return '';
  }
}

function describeLaunchError(error: Error): string {
  const tail = diagnosticField(error, 'message').slice(-TAIL_BYTES) || 'Step launch failed';
  const code = diagnosticField(error, 'code');
  if (!code || tail.includes(code)) return tail;
  const suffix = ` (${code})`;
  return suffix.length > TAIL_BYTES ? code.slice(-TAIL_BYTES) : (tail + suffix).slice(-TAIL_BYTES);
}

function freezeOutcome(outcome: StepOutcome): StepOutcome {
  Object.freeze(outcome.evidence);
  return Object.freeze(outcome);
}

function rejectedStep(command: string, error: Error): RunningStep {
  const emptySha256 = createHash('sha256').digest('hex');
  const done = Promise.resolve(freezeOutcome({
    evidence: { command, exitCode: null, timedOut: false, stdoutSha256: emptySha256, stderrSha256: emptySha256 },
    tail: describeLaunchError(error),
    signal: null,
    stoppedByRunner: false,
  }));
  return { done, exited: () => true, stop: () => done };
}

export function startStep(command: string, cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number): RunningStep {
  const launched = launchStep(command, cwd, env);
  if (!launched.ok) return rejectedStep(command, launched.error);
  const { child } = launched;
  const stdoutHash = createHash('sha256');
  const stderrHash = createHash('sha256');
  let tail = '';
  let cause: 'running' | 'stop' | 'timeout' = 'running';
  let exited = false;
  child.stdout.on('data', (chunk: Buffer) => {
    stdoutHash.update(chunk);
    tail = (tail + chunk.toString('utf8')).slice(-TAIL_BYTES);
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderrHash.update(chunk);
    tail = (tail + chunk.toString('utf8')).slice(-TAIL_BYTES);
  });
  const deadline = performance.now() + timeoutMs;
  const timer = setTimeout(() => {
    cause = 'timeout';
    killGroup(child.pid);
  }, timeoutMs);
  let drain: NodeJS.Timeout | undefined;
  child.on('exit', () => {
    exited = true;
    clearTimeout(timer);
    killGroup(child.pid);
    drain = setTimeout(() => {
      child.stdout.destroy();
      child.stderr.destroy();
    }, DRAIN_MS);
  });
  let launchError = '';
  child.on('error', (error) => {
    clearTimeout(timer);
    launchError = describeLaunchError(error);
  });
  const done = new Promise<StepOutcome>((resolveDone) => {
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      clearTimeout(drain);
      exited = true;
      resolveDone(freezeOutcome({
        evidence: {
          command, exitCode: launchError === '' ? code : null, timedOut: launchError === '' && cause === 'timeout',
          stdoutSha256: stdoutHash.digest('hex'), stderrSha256: stderrHash.digest('hex'),
        },
        tail: `${tail}${launchError}`.slice(-TAIL_BYTES),
        signal,
        stoppedByRunner: cause === 'stop' && signal === 'SIGKILL',
      }));
    });
  });
  return {
    done,
    exited: () => exited,
    stop: () => {
      if (!exited && cause === 'running') {
        cause = performance.now() < deadline ? 'stop' : 'timeout';
        clearTimeout(timer);
        killGroup(child.pid);
      }
      return done;
    },
  };
}

export function runStep(command: string, cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<StepOutcome> {
  return startStep(command, cwd, env, timeoutMs).done;
}
