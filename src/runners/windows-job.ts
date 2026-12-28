import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveCacheRoot } from '../core/cache.js';

export interface WindowsJobPlan {
  readonly file: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}

export interface WindowsJobHost<Child extends EventEmitter> {
  readonly platform: NodeJS.Platform;
  readonly systemRoot: string | undefined;
  readonly comSpec?: string | undefined;
  readonly node: string;
  readonly relay: string;
  readonly temp: string | undefined;
  readonly tmp: string | undefined;
  readonly makeScratch: () => string;
  readonly removeScratch: (path: string) => void;
  readonly spawn: (plan: WindowsJobPlan) => Child;
}

export interface WindowsJob<Child extends EventEmitter> {
  readonly child: Child;
  readonly retireScratch: () => void;
}

const SYSTEM_ROOT = /^[a-z]:(?:\\[^\\/:*?"<>|]+)+\\?$/i;
const COMMAND_FILE = /^[a-z]:(?:\\[^\\/:*?"<>|]+)+$/i;

const SUPERVISOR = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  $PSModuleAutoLoadingPreference = 'None'
  Import-Module ($PSHOME + '\\Modules\\Microsoft.PowerShell.Utility\\Microsoft.PowerShell.Utility.psd1')
  Add-Type -TypeDefinition '
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class SvegaJob {
  [StructLayout(LayoutKind.Sequential)]
  public struct BasicLimits {
    public long ProcessTime, JobTime;
    public uint Flags;
    public UIntPtr MinimumSet, MaximumSet;
    public uint ActiveProcesses;
    public UIntPtr Affinity;
    public uint Priority, Scheduling;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct ExtendedLimits {
    public BasicLimits Basic;
    public ulong Reads, Writes, Others, ReadBytes, WriteBytes, OtherBytes;
    public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
  }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits limits, uint size);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")]
  static extern IntPtr GetCurrentProcess();
  public static void Own() {
    const uint KillOnJobClose = 0x2000;
    const int ExtendedLimitInformation = 9;
    IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
    if (job == IntPtr.Zero) throw new Win32Exception();
    ExtendedLimits limits = new ExtendedLimits();
    limits.Basic.Flags = KillOnJobClose;
    uint size = (uint)Marshal.SizeOf(typeof(ExtendedLimits));
    if (!SetInformationJobObject(job, ExtendedLimitInformation, ref limits, size)) throw new Win32Exception();
    if (!AssignProcessToJobObject(job, GetCurrentProcess())) throw new Win32Exception();
  }
}'
  [SvegaJob]::Own()
  $env:TEMP = $env:SVEGA_JOB_TEMP
  $env:TMP = $env:SVEGA_JOB_TMP
  $start = New-Object System.Diagnostics.ProcessStartInfo
  $start.FileName = $env:SVEGA_JOB_NODE
  $start.Arguments = '"' + $env:SVEGA_JOB_RELAY + '" --serve'
  $start.UseShellExecute = $false
  $relay = [System.Diagnostics.Process]::Start($start)
  $relay.WaitForExit()
  exit $relay.ExitCode
} catch {
  [Console]::Error.WriteLine('Windows job supervisor failed: ' + $_.Exception.Message)
  exit 125
}
`;

function resolveComSpec(comSpec: string | undefined, system: string): string {
  return comSpec !== undefined && COMMAND_FILE.test(comSpec) && win32.normalize(comSpec) === comSpec
    ? comSpec
    : win32.join(system, 'cmd.exe');
}

export function planWindowsJob(
  { platform, systemRoot, comSpec, node, relay, temp, tmp }: Pick<
    WindowsJobHost<EventEmitter>, 'platform' | 'systemRoot' | 'comSpec' | 'node' | 'relay' | 'temp' | 'tmp'
  >,
  makeScratch: () => string,
): WindowsJobPlan & { readonly scratch: string } {
  if (platform !== 'win32') throw new Error('Windows job protection requires Windows');
  if (systemRoot === undefined || !SYSTEM_ROOT.test(systemRoot) || win32.normalize(systemRoot) !== systemRoot) {
    throw new Error('Windows job protection requires a valid SystemRoot');
  }
  const system = win32.join(systemRoot, 'System32');
  const shell = win32.join(system, 'WindowsPowerShell', 'v1.0');
  const scratch = makeScratch();
  return {
    file: win32.join(shell, 'powershell.exe'),
    // Windows PowerShell otherwise reads redirected input itself, and the relay needs all of it.
    args: ['-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-OutputFormat', 'Text', '-Command', SUPERVISOR],
    cwd: system,
    env: {
      SystemRoot: systemRoot, ComSpec: resolveComSpec(comSpec, system),
      PATH: system, PSModulePath: win32.join(shell, 'Modules'),
      TEMP: scratch, TMP: scratch, SVEGA_JOB_TEMP: temp, SVEGA_JOB_TMP: tmp,
      SVEGA_JOB_NODE: node, SVEGA_JOB_RELAY: relay,
    },
    scratch,
  };
}

export function launchWindowsJob<Child extends EventEmitter>(host: WindowsJobHost<Child>): WindowsJob<Child> {
  const { scratch, ...plan } = planWindowsJob(host, host.makeScratch);
  let owned = true;
  const retireScratch = (): void => {
    if (!owned) return;
    owned = false;
    host.removeScratch(scratch);
  };
  try {
    const child = host.spawn(plan);
    child.once('error', retireScratch);
    child.once('exit', retireScratch);
    return { child, retireScratch };
  } catch (error) {
    retireScratch();
    throw error;
  }
}

export function startWindowsJob(): WindowsJob<ChildProcessWithoutNullStreams> {
  return launchWindowsJob({
    platform: process.platform,
    systemRoot: process.env['SystemRoot'],
    comSpec: process.env['ComSpec'],
    node: process.execPath,
    relay: fileURLToPath(new URL('./windows-relay.js', import.meta.url)),
    temp: process.env['TEMP'],
    tmp: process.env['TMP'],
    makeScratch: () => {
      const parent = join(resolve(resolveCacheRoot()), 'scratch');
      mkdirSync(parent, { recursive: true, mode: 0o700 });
      return mkdtempSync(join(parent, 'windows-job-'));
    },
    removeScratch: (path) => {
      try {
        rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {
        process.emitWarning(`Could not remove Windows job scratch directory ${path}`);
      }
    },
    spawn: ({ file, args, cwd, env }) => spawn(file, [...args], { cwd, env, windowsHide: true }),
  });
}
