import { spawn, spawnSync } from 'node:child_process';
import { constants } from 'node:os';
import { win32 } from 'node:path';

const LIMIT_SECONDS = 180;
const EXIT_LIMIT_MS = 5_000;
const TASKKILL_LIMIT_MS = 5_000;
const INTERRUPTS = ['SIGINT', 'SIGTERM', 'SIGHUP'];

const currentSystem = {
  platform: process.platform,
  systemRoot: process.env.SystemRoot,
  kill: (pid, signal) => { process.kill(pid, signal); },
  run: (file, args, options) => { spawnSync(file, args, options); },
};

export function killSmokeTree(leader, system = currentSystem) {
  const { pid } = leader;
  if (!Number.isSafeInteger(pid) || pid <= 1) return;
  const windows = system.platform === 'win32';
  if (windows && (leader.exitCode !== null || leader.signalCode !== null)) return;
  try {
    if (windows) {
      const SystemRoot = /^[a-z]:\\/i.test(system.systemRoot ?? '') ? system.systemRoot : 'C:\\Windows';
      system.run(win32.join(SystemRoot, 'System32', 'taskkill.exe'), ['/pid', String(pid), '/t', '/f'], {
        env: { SystemRoot }, stdio: 'ignore', timeout: TASKKILL_LIMIT_MS, windowsHide: true,
      });
    } else {
      system.kill(-pid, 'SIGKILL');
    }
  } catch {}
  leader.kill('SIGKILL');
}

const currentHost = {
  spawn: (args) => spawn(process.execPath, args, { detached: process.platform !== 'win32', stdio: 'inherit' }),
  after: (ms, run) => {
    const timer = setTimeout(run, ms);
    return () => { clearTimeout(timer); };
  },
  killTree: (child) => { killSmokeTree(child); },
  onInterrupt: (run) => {
    for (const signal of INTERRUPTS) process.on(signal, run);
    return () => { for (const signal of INTERRUPTS) process.off(signal, run); };
  },
};

export function superviseSmoke(args, host = currentHost) {
  return new Promise((resolve) => {
    const releases = [];
    let child;
    let result;

    const settle = (next) => {
      result ??= next;
      for (const release of releases.splice(0)) release();
      child?.unref();
      resolve(result);
    };
    const stop = (status, failure) => {
      if (result !== undefined) return;
      result = { status, failure };
      host.killTree(child);
      releases.push(host.after(EXIT_LIMIT_MS, () => { settle(result); }));
    };
    const failLaunch = (error) => {
      settle({ status: 1, failure: `Smoke worker could not start: ${String(error)}` });
    };

    releases.push(host.after(LIMIT_SECONDS * 1_000, () => { stop(1, `Timed out after ${LIMIT_SECONDS} seconds`); }));
    releases.push(host.onInterrupt((signal) => {
      stop(128 + constants.signals[signal], `Interrupted by ${signal}`);
    }));
    try {
      child = host.spawn(args);
    } catch (error) {
      failLaunch(error);
      return;
    }
    child.on('error', (error) => {
      if (child.pid === undefined) failLaunch(error);
      else stop(1, `Smoke worker failed: ${String(error)}`);
    });
    child.on('exit', (code, signal) => {
      if (code === 0) {
        settle({ status: 0 });
        return;
      }
      if (result === undefined) host.killTree(child);
      settle({
        status: 1,
        failure: signal === null ? `Smoke worker exited with code ${code}` : `Smoke worker ended by ${signal}`,
      });
    });
  });
}
