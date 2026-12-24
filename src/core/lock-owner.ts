import { readFileSync, readlinkSync, statfsSync } from 'node:fs';

export interface OwnerHost {
  readonly platform: NodeJS.Platform;
  readonly pid: number;
  readonly pidIsAlive: (pid: number) => boolean;
  readonly read: (path: string) => string;
  readonly link: (path: string) => string;
  readonly fsType: (path: string) => number;
}

export interface LockOwners {
  readonly evidence: () => string;
  readonly isGone: (pid: number, readEvidence: () => string | undefined) => boolean;
}

export function hasCode(error: unknown, ...codes: string[]): boolean {
  return error instanceof Error && 'code' in error
    && typeof error.code === 'string' && codes.includes(error.code);
}

const systemHost: OwnerHost = {
  platform: process.platform,
  pid: process.pid,
  pidIsAlive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if (hasCode(error, 'ESRCH')) return false;
      if (hasCode(error, 'EPERM')) return true;
      throw error;
    }
  },
  read: (path) => readFileSync(path, 'utf8'),
  link: (path) => readlinkSync(path),
  fsType: (path) => statfsSync(path).type,
};

interface OwnerClaim {
  readonly text: string;
  readonly domain: string;
  readonly bootId: string | undefined;
  readonly startTicks: string;
}

function parseClaim(text: string): OwnerClaim | undefined {
  const [, domain, bootId, startTicks] = /^(v1 (?:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})|-) pid:\[\d+\] (?:time:\[\d+\]|-)) (0|[1-9]\d*)$/.exec(text) ?? [];
  return domain === undefined || startTicks === undefined ? undefined : { text, domain, bootId, startTicks };
}

function parseStat(stat: string): { readonly pid: string; readonly startTicks: string } | undefined {
  const [, pid, startTicks] = /^(\d+) \(.*\) \S(?: -?\d+){18} (\d+) /s.exec(stat) ?? [];
  return pid === undefined || startTicks === undefined ? undefined : { pid, startTicks };
}

function attempt<T>(operation: () => T): T | undefined {
  try {
    return operation();
  } catch {
    return undefined;
  }
}

function readTimeNamespace(host: OwnerHost): string {
  try {
    return host.link('/proc/self/ns/time');
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return '-';
    throw error;
  }
}

const BOOT_ID = '/proc/sys/kernel/random/boot_id';
const PROC_FS = 0x9fa0;

// Container managers can mount a private file over boot_id, so only a procfs value identifies the kernel.
function readOwnClaim(host: OwnerHost): OwnerClaim | undefined {
  return attempt(() => {
    const boot = attempt(() => host.fsType(BOOT_ID)) === PROC_FS ? host.read(BOOT_ID).trim() : '-';
    const namespaces = `${host.link('/proc/self/ns/pid')} ${readTimeNamespace(host)}`;
    return parseClaim(`v1 ${boot} ${namespaces} ${parseStat(host.read('/proc/self/stat'))?.startTicks}`);
  });
}

// NSpid lists one PID per namespace from the /proc mount inward, so a single entry means /proc uses our PID namespace.
function procMapsOwnPids(host: OwnerHost): boolean {
  const status = attempt(() => host.read('/proc/self/status')) ?? '';
  return /^NSpid:\t(\d+)$/m.exec(status)?.[1] === String(host.pid);
}

export function createLockOwners(host: OwnerHost = systemHost): LockOwners {
  let cached: OwnerClaim | undefined;
  const ownClaim = (): OwnerClaim | undefined => (cached ??= host.platform === 'linux' ? readOwnClaim(host) : undefined);
  return {
    evidence: () => ownClaim()?.text ?? '',
    isGone(pid, readEvidence) {
      const alive = host.pidIsAlive(pid);
      const own = ownClaim();
      if (alive && own === undefined) return false;
      const evidence = readEvidence();
      if (evidence === '') return !alive;
      const claim = evidence === undefined ? undefined : parseClaim(evidence);
      if (own?.bootId === undefined || claim?.domain !== own.domain) return false;
      if (!alive) return true;
      if ((pid === host.pid && evidence === own.text) || !procMapsOwnPids(host)) return false;
      const current = parseStat(attempt(() => host.read(`/proc/${pid}/stat`)) ?? '');
      return current?.pid === String(pid) && current.startTicks !== claim.startTicks;
    },
  };
}
