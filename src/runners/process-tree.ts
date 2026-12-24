import { spawnSync, type SpawnSyncOptions } from 'node:child_process';
import { win32 } from 'node:path';

export interface OwnedProcess {
  readonly pid?: number | undefined;
  kill(signal: NodeJS.Signals): boolean;
}

export interface TreeSystem {
  readonly platform: NodeJS.Platform;
  readonly systemRoot: string | undefined;
  readonly kill: (pid: number, signal: NodeJS.Signals) => void;
  readonly run: (file: string, args: readonly string[], options: SpawnSyncOptions) => void;
}

const TASKKILL_LIMIT_MS = 5_000;

const currentSystem: TreeSystem = {
  platform: process.platform,
  systemRoot: process.env['SystemRoot'],
  kill: (pid, signal) => { process.kill(pid, signal); },
  run: (file, args, options) => { spawnSync(file, args, options); },
};

function signalTree(pid: number, system: TreeSystem): void {
  if (system.platform !== 'win32') {
    system.kill(-pid, 'SIGKILL');
    return;
  }
  const root = system.systemRoot;
  const SystemRoot = root !== undefined && /^[a-z]:\\/i.test(root) ? root : 'C:\\Windows';
  system.run(win32.join(SystemRoot, 'System32', 'taskkill.exe'), ['/pid', String(pid), '/t', '/f'], {
    env: { SystemRoot }, stdio: 'ignore', timeout: TASKKILL_LIMIT_MS, windowsHide: true,
  });
}

export function killProcessTree(leader: OwnedProcess, system: TreeSystem = currentSystem): void {
  const { pid } = leader;
  if (pid === undefined) return;
  try {
    signalTree(pid, system);
  } catch {}
  leader.kill('SIGKILL');
}
