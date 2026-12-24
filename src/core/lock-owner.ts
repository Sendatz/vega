import { readFileSync, readlinkSync, statfsSync } from 'node:fs';

export interface OwnerHost {
  readonly platform: NodeJS.Platform;
  readonly pid: number;
  readonly pidIsAlive: (pid: number) => boolean;
  readonly read: (path: string) => string;
  readonly link: (path: string) => string;
  readonly fsType: (path: string) => number;
}

export type OwnerState = 'gone' | 'held' | 'undecided';

export interface LockOwners {
  readonly evidence: (directory: string) => string;
  readonly stateOf: (pid: number, ownerPath: string, readEvidence: () => string | undefined) => OwnerState;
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

type OwnerClaim = ReturnType<typeof parseClaim>;
function parseClaim(text: string) {
  const match = /^v1 ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|-) (pid:\[\d+\] (?:time:\[\d+\]|-)) (0|[1-9]\d*)( local)?$/.exec(text);
  const [, boot, namespaces, startTicks, local] = match ?? [];
  if (boot === undefined || namespaces === undefined || startTicks === undefined) return undefined;
  return { text, boot, namespaces, startTicks, local: local !== undefined };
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
const UNVERIFIED_BOOT = '-';
const PROC_FS = 0x9fa0;
const SINGLE_KERNEL_FS = new Set([/* ext */ 0xef53, /* XFS */ 0x58465342, /* Btrfs */ 0x9123683e, /* F2FS */ 0xf2f52010]);
const isLocal = (host: OwnerHost, path: string): boolean => attempt(() => SINGLE_KERNEL_FS.has(host.fsType(path))) === true;

// Container managers can mount a private file over boot_id, so only a procfs value identifies the kernel.
function readOwnClaim(host: OwnerHost): OwnerClaim {
  return attempt(() => {
    const boot = attempt(() => host.fsType(BOOT_ID)) === PROC_FS ? host.read(BOOT_ID).trim() : UNVERIFIED_BOOT;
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
  let cached: OwnerClaim;
  const ownClaim = (): OwnerClaim => {
    if (host.platform === 'linux') cached ??= readOwnClaim(host);
    return cached;
  };
  return {
    evidence(directory) {
      const own = ownClaim();
      return own === undefined ? '' : `${own.text}${isLocal(host, directory) ? ' local' : ''}`;
    },
    stateOf(pid, ownerPath, readEvidence) {
      const alive = host.pidIsAlive(pid);
      const own = ownClaim();
      const evidence = readEvidence();
      if (evidence === '') return alive ? 'held' : 'gone';
      const claim = evidence === undefined ? undefined : parseClaim(evidence);
      if (own === undefined || claim === undefined) return 'undecided';
      const goneIfVerified = [own.boot, claim.boot].includes(UNVERIFIED_BOOT) ? 'undecided' : 'gone';
      // A server or VM host sees local storage while its remote client still runs, so the owner must have seen it too.
      if (claim.boot !== own.boot) return claim.local && isLocal(host, ownerPath) ? goneIfVerified : 'undecided';
      if (claim.namespaces !== own.namespaces) return 'undecided';
      if (!alive) return goneIfVerified;
      if (!procMapsOwnPids(host)) return 'held';
      const current = parseStat(attempt(() => host.read(`/proc/${pid}/stat`)) ?? '');
      return current?.pid === String(pid) && current.startTicks !== claim.startTicks ? goneIfVerified : 'held';
    },
  };
}
