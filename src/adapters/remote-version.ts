import { execFile } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  readRemoteOriginUrlSync,
  tryIsWorktreeCleanAtHead,
  tryResolveLooseCommit,
  tryResolveSymbolicRef,
} from '../core/git.js';
import type {
  InstallMethod,
  RemoteChannel,
  RemoteVersionCheckResult,
  RemoteVersionComparison,
} from '../types.js';

const execFileAsync = promisify(execFile);

const DEFAULT_TIMEOUT_MS = 8_000;
const MAX_RESPONSE_BYTES = 256 * 1024;

export const REMOTE_ENDPOINTS: Readonly<Record<RemoteChannel, string>> = {
  'github-main': 'https://api.github.com/repos/Sendatz/vega/commits/main',
  'npm-latest': 'https://registry.npmjs.org/@sendatz%2fvega/latest',
};

const ALLOWLISTED_ENDPOINTS: ReadonlySet<string> = new Set(Object.values(REMOTE_ENDPOINTS));
const OFFICIAL_REPO_PATTERN = /github\.com[:/]sendatz\/vega(?:\.git)?$/i;
const SHA40_PATTERN = /^[0-9a-f]{40}$/i;
const SEMVER_PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export interface DetectedInstallInfo {
  readonly installMethod: InstallMethod;
  readonly installedCommit?: string;
  readonly dirtyCheckout?: boolean;
  readonly branch?: string;
  readonly hasNonOfficialRemote?: boolean;
}

export interface CheckRemoteVersionOptions {
  readonly svegaRoot: string;
  readonly installedVersion: string;
  readonly channel?: RemoteChannel;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly scheduleTimeout?: (onTimeout: () => void, timeoutMs: number) => () => void;
  readonly now?: () => Date;
  readonly installInfo?: DetectedInstallInfo;
}

export interface CheckRemoteVersionOutput {
  readonly result: RemoteVersionCheckResult;
  readonly exitCode: 0 | 1;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readJsonFile(path: string): Record<string, unknown> | undefined {
  try {
    const raw = readFileSync(path, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

async function runGitReadOnly(cwd: string, args: readonly string[]): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], {
      timeout: 2_000,
      maxBuffer: 256 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
    });
    return stdout.trim();
  } catch {
    return undefined;
  }
}

function extractCommitFromResolved(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const hashIndex = value.lastIndexOf('#');
  if (hashIndex === -1) return undefined;
  const candidate = value.slice(hashIndex + 1).trim();
  return SHA40_PATTERN.test(candidate) ? candidate.toLowerCase() : undefined;
}

function inspectNpmMetadata(svegaRoot: string, pkg: Record<string, unknown>): DetectedInstallInfo | undefined {
  let resolved = typeof pkg._resolved === 'string' ? pkg._resolved : undefined;
  let from = typeof pkg._from === 'string' ? pkg._from : undefined;

  if (resolved === undefined && from === undefined) {
    const scopeDir = dirname(svegaRoot);
    const nodeModulesDir = dirname(scopeDir);
    const hiddenLock = readJsonFile(join(nodeModulesDir, '.package-lock.json'));
    const packages = hiddenLock !== undefined && isPlainObject(hiddenLock.packages)
      ? hiddenLock.packages
      : undefined;
    const entry = packages !== undefined && isPlainObject(packages['node_modules/@sendatz/vega'])
      ? packages['node_modules/@sendatz/vega']
      : undefined;
    if (entry !== undefined) {
      resolved = typeof entry.resolved === 'string' ? entry.resolved : undefined;
    }
  }

  const combined = `${from ?? ''} ${resolved ?? ''}`;
  if (/github:sendatz\/vega/i.test(combined) || /github\.com[:/]sendatz\/vega/i.test(combined)) {
    const commit = extractCommitFromResolved(resolved) ?? extractCommitFromResolved(from);
    return {
      installMethod: 'npm-git',
      ...(commit === undefined ? {} : { installedCommit: commit }),
    };
  }
  if (resolved !== undefined && /^https:\/\/registry\.npmjs\.org\/@sendatz(?:\/|%2f)vega\//i.test(resolved)) {
    return { installMethod: 'npm-registry' };
  }
  return undefined;
}

export async function detectInstallMethod(svegaRoot: string): Promise<DetectedInstallInfo> {
  const root = resolve(svegaRoot);
  const pkg = readJsonFile(join(root, 'package.json'));
  if (pkg === undefined || pkg.name !== '@sendatz/vega') {
    return { installMethod: 'unknown' };
  }

  const gitMarker = statSync(join(root, '.git'), { throwIfNoEntry: false });
  if (gitMarker !== undefined) {
    const [fastHead, fastSym, fastClean] = await Promise.all([
      tryResolveLooseCommit(root, 'HEAD'),
      tryResolveSymbolicRef(root, 'HEAD'),
      tryIsWorktreeCleanAtHead(root),
    ]);
    let fastOrigin = readRemoteOriginUrlSync(root);
    if (fastOrigin === undefined && gitMarker.isDirectory()) {
      try {
        const cfg = readFileSync(join(root, '.git', 'config'), 'utf8');
        if (!/\[(?:include|includeIf)\b/i.test(cfg) && !/\[remote\s+"origin"\]/i.test(cfg)) {
          fastOrigin = '';
        }
      } catch {}
    }
    const [headSha, branch, originUrl, statusOut] = await Promise.all([
      typeof fastHead === 'string'
        ? Promise.resolve(fastHead)
        : fastHead === null
          ? Promise.resolve(undefined)
          : runGitReadOnly(root, ['rev-parse', '--verify', 'HEAD']),
      fastSym === null
        ? Promise.resolve('HEAD')
        : typeof fastSym === 'string' && fastSym.startsWith('refs/heads/')
          ? Promise.resolve(fastSym.slice('refs/heads/'.length))
          : runGitReadOnly(root, ['rev-parse', '--abbrev-ref', 'HEAD']),
      fastOrigin !== undefined
        ? Promise.resolve(fastOrigin === '' ? undefined : fastOrigin)
        : runGitReadOnly(root, ['config', '--get', 'remote.origin.url']),
      typeof fastClean === 'boolean'
        ? Promise.resolve(fastClean ? '' : 'M')
        : runGitReadOnly(root, ['status', '--porcelain']),
    ]);
    if (headSha !== undefined && SHA40_PATTERN.test(headSha)) {
      const hasNonOfficialRemote = originUrl !== undefined
        && originUrl.length > 0
        && !OFFICIAL_REPO_PATTERN.test(originUrl);
      return {
        installMethod: 'checkout',
        installedCommit: headSha.toLowerCase(),
        dirtyCheckout: (statusOut ?? '').length > 0,
        ...(branch === undefined ? {} : { branch }),
        ...(hasNonOfficialRemote ? { hasNonOfficialRemote: true } : {}),
      };
    }
  }

  const npmInfo = inspectNpmMetadata(root, pkg);
  if (npmInfo !== undefined) return npmInfo;

  return { installMethod: 'unknown' };
}

interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
}

function parseSemver(version: string): ParsedSemver | undefined {
  const match = SEMVER_PATTERN.exec(version.trim());
  if (match?.[1] === undefined || match[2] === undefined || match[3] === undefined) return undefined;
  const prerelease = match[4] === undefined ? [] : match[4].split('.');
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: Number.parseInt(match[3], 10),
    prerelease,
  };
}

function comparePrerelease(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 && b.length === 0) return 0;
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const ai = a[i];
    const bi = b[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) return Number.parseInt(ai, 10) - Number.parseInt(bi, 10);
    if (aNum) return -1;
    if (bNum) return 1;
    return ai < bi ? -1 : 1;
  }
  return 0;
}

export function compareSemver(a: string, b: string): number | undefined {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (pa === undefined || pb === undefined) return undefined;
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  return comparePrerelease(pa.prerelease, pb.prerelease);
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (response.body === null) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`Remote response exceeded ${maxBytes} byte limit`);
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value !== undefined) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new Error(`Remote response exceeded ${maxBytes} byte limit`);
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

function buildInstructions(
  installMethod: InstallMethod,
  channel: RemoteChannel | 'unknown',
  svegaRoot: string,
  dirtyCheckout?: boolean,
): readonly string[] {
  if (channel === 'unknown') {
    return [
      'Identify how Vega was installed, then re-run with an explicit channel:',
      '  svega upgrade --check-remote --channel github-main',
      '  svega upgrade --check-remote --channel npm-latest',
    ];
  }
  if (installMethod === 'checkout') {
    const lines: string[] = [];
    if (dirtyCheckout) {
      lines.push(`Warning: Git checkout at ${svegaRoot} has uncommitted changes; commit or stash them before updating.`);
    }
    lines.push(
      `git -C ${svegaRoot} pull --ff-only && npm --prefix ${svegaRoot} ci && npm --prefix ${svegaRoot} run build`,
      'Then run: svega upgrade --apply',
    );
    return lines;
  }
  if (installMethod === 'npm-git' || channel === 'github-main') {
    return [
      'npm install -g github:Sendatz/vega',
      'Then run: svega upgrade --apply',
    ];
  }
  return [
    'npm install -g @sendatz/vega@latest',
    'Then run: svega upgrade --apply',
  ];
}

export async function checkRemoteVersion(options: CheckRemoteVersionOptions): Promise<CheckRemoteVersionOutput> {
  const checkedAt = (options.now?.() ?? new Date()).toISOString();
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const installInfo = options.installInfo ?? await detectInstallMethod(options.svegaRoot);

  let channel: RemoteChannel | 'unknown';
  let channelSource: 'detected' | 'explicit' | 'unknown';
  if (options.channel !== undefined) {
    channel = options.channel;
    channelSource = 'explicit';
  } else if (installInfo.installMethod === 'checkout') {
    if (installInfo.hasNonOfficialRemote) {
      channel = 'unknown';
      channelSource = 'unknown';
    } else {
      channel = 'github-main';
      channelSource = 'detected';
    }
  } else if (installInfo.installMethod === 'npm-git') {
    channel = 'github-main';
    channelSource = 'detected';
  } else if (installInfo.installMethod === 'npm-registry') {
    channel = 'npm-latest';
    channelSource = 'detected';
  } else {
    channel = 'unknown';
    channelSource = 'unknown';
  }

  if (channel === 'unknown') {
    const reason = installInfo.hasNonOfficialRemote
      ? 'Git checkout tracks a non-official remote; pass --channel github-main or --channel npm-latest to query upstream explicitly.'
      : 'Could not determine installation channel automatically. Pass --channel github-main or --channel npm-latest.';
    return {
      exitCode: 1,
      result: {
        installMethod: installInfo.installMethod,
        channel: 'unknown',
        channelSource,
        installedVersion: options.installedVersion,
        ...(installInfo.installedCommit === undefined ? {} : { installedCommit: installInfo.installedCommit }),
        ...(installInfo.dirtyCheckout === undefined ? {} : { dirtyCheckout: installInfo.dirtyCheckout }),
        comparison: 'unknown',
        checkedAt,
        message: reason,
        instructions: buildInstructions(installInfo.installMethod, 'unknown', options.svegaRoot, installInfo.dirtyCheckout),
        error: reason,
      },
    };
  }

  const endpoint = REMOTE_ENDPOINTS[channel];
  if (!ALLOWLISTED_ENDPOINTS.has(endpoint)) {
    throw new Error(`Refusing to contact non-allowlisted endpoint: ${endpoint}`);
  }

  const controller = new AbortController();
  let settled = false;
  let cancelTimer: (() => void) | undefined;
  const armTimer = () => {
    if (settled) return;
    if (options.scheduleTimeout !== undefined) {
      cancelTimer = options.scheduleTimeout(() => controller.abort(), timeoutMs);
    } else {
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      cancelTimer = () => clearTimeout(timer);
    }
  };
  let response: Response;
  let bodyText: string;
  try {
    const work = (async () => {
      const res = await fetchImpl(endpoint, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': '@sendatz/vega',
        },
        redirect: 'error',
        signal: controller.signal,
      });
      const text = await readBoundedText(res, MAX_RESPONSE_BYTES);
      return { res, text };
    })();
    void work.then(() => { settled = true; }, () => { settled = true; });
    if (options.scheduleTimeout !== undefined) {
      armTimer();
    } else {
      let defer: Promise<void> = Promise.resolve();
      for (let step = 0; step < 6; step += 1) defer = defer.then(() => undefined);
      void defer.then(armTimer);
    }
    const completed = await work;
    response = completed.res;
    bodyText = completed.text;
  } catch (error) {
    const isAbort = error instanceof Error && error.name === 'AbortError';
    const detail = isAbort
      ? `Remote check timed out after ${timeoutMs}ms`
      : error instanceof Error ? error.message : String(error);
    return {
      exitCode: 1,
      result: {
        installMethod: installInfo.installMethod,
        channel,
        channelSource,
        endpoint,
        installedVersion: options.installedVersion,
        ...(installInfo.installedCommit === undefined ? {} : { installedCommit: installInfo.installedCommit }),
        ...(installInfo.dirtyCheckout === undefined ? {} : { dirtyCheckout: installInfo.dirtyCheckout }),
        comparison: 'unknown',
        checkedAt,
        message: `Could not check upstream (${channel}): ${detail}`,
        instructions: buildInstructions(installInfo.installMethod, channel, options.svegaRoot, installInfo.dirtyCheckout),
        error: detail,
      },
    };
  } finally {
    settled = true;
    cancelTimer?.();
  }

  if (response.status === 403 || response.status === 429) {
    const detail = `Rate limit reached on ${channel} (HTTP ${response.status})`;
    return {
      exitCode: 1,
      result: {
        installMethod: installInfo.installMethod,
        channel,
        channelSource,
        endpoint,
        installedVersion: options.installedVersion,
        ...(installInfo.installedCommit === undefined ? {} : { installedCommit: installInfo.installedCommit }),
        ...(installInfo.dirtyCheckout === undefined ? {} : { dirtyCheckout: installInfo.dirtyCheckout }),
        comparison: 'unknown',
        checkedAt,
        message: `Could not check upstream: ${detail}.`,
        instructions: buildInstructions(installInfo.installMethod, channel, options.svegaRoot, installInfo.dirtyCheckout),
        error: detail,
      },
    };
  }

  if (response.status === 404 && channel === 'npm-latest') {
    const detail = 'Package @sendatz/vega is not published on the public npm registry (HTTP 404)';
    return {
      exitCode: 1,
      result: {
        installMethod: installInfo.installMethod,
        channel,
        channelSource,
        endpoint,
        installedVersion: options.installedVersion,
        ...(installInfo.installedCommit === undefined ? {} : { installedCommit: installInfo.installedCommit }),
        ...(installInfo.dirtyCheckout === undefined ? {} : { dirtyCheckout: installInfo.dirtyCheckout }),
        comparison: 'unknown',
        checkedAt,
        message: `${detail}. Use --channel github-main to check GitHub main instead.`,
        instructions: [
          'svega upgrade --check-remote --channel github-main',
          'npm install -g github:Sendatz/vega',
        ],
        error: detail,
      },
    };
  }

  if (!response.ok) {
    const detail = `Upstream returned HTTP ${response.status}`;
    return {
      exitCode: 1,
      result: {
        installMethod: installInfo.installMethod,
        channel,
        channelSource,
        endpoint,
        installedVersion: options.installedVersion,
        ...(installInfo.installedCommit === undefined ? {} : { installedCommit: installInfo.installedCommit }),
        ...(installInfo.dirtyCheckout === undefined ? {} : { dirtyCheckout: installInfo.dirtyCheckout }),
        comparison: 'unknown',
        checkedAt,
        message: `Could not check upstream (${channel}): ${detail}.`,
        instructions: buildInstructions(installInfo.installMethod, channel, options.svegaRoot, installInfo.dirtyCheckout),
        error: detail,
      },
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    const detail = `Malformed JSON response from ${channel}`;
    return {
      exitCode: 1,
      result: {
        installMethod: installInfo.installMethod,
        channel,
        channelSource,
        endpoint,
        installedVersion: options.installedVersion,
        ...(installInfo.installedCommit === undefined ? {} : { installedCommit: installInfo.installedCommit }),
        ...(installInfo.dirtyCheckout === undefined ? {} : { dirtyCheckout: installInfo.dirtyCheckout }),
        comparison: 'unknown',
        checkedAt,
        message: `Could not check upstream: ${detail}.`,
        instructions: buildInstructions(installInfo.installMethod, channel, options.svegaRoot, installInfo.dirtyCheckout),
        error: detail,
      },
    };
  }

  if (channel === 'github-main') {
    const sha = isPlainObject(parsed) && typeof parsed.sha === 'string' ? parsed.sha.trim() : undefined;
    if (sha === undefined || !SHA40_PATTERN.test(sha)) {
      const detail = 'GitHub API response did not contain a valid commit SHA';
      return {
        exitCode: 1,
        result: {
          installMethod: installInfo.installMethod,
          channel,
          channelSource,
          endpoint,
          installedVersion: options.installedVersion,
          ...(installInfo.installedCommit === undefined ? {} : { installedCommit: installInfo.installedCommit }),
          ...(installInfo.dirtyCheckout === undefined ? {} : { dirtyCheckout: installInfo.dirtyCheckout }),
          comparison: 'unknown',
          checkedAt,
          message: `Could not check upstream: ${detail}.`,
          instructions: buildInstructions(installInfo.installMethod, channel, options.svegaRoot, installInfo.dirtyCheckout),
          error: detail,
        },
      };
    }
    const upstreamSha = sha.toLowerCase();
    const shortUpstream = upstreamSha.slice(0, 12);
    let comparison: RemoteVersionComparison;
    let message: string;
    if (installInfo.installedCommit === undefined) {
      comparison = 'unknown';
      message = `Upstream github-main is at ${shortUpstream}; installed commit is unknown (running v${options.installedVersion}).`;
    } else if (installInfo.installedCommit === upstreamSha) {
      comparison = 'equal';
      message = `Installed commit ${installInfo.installedCommit.slice(0, 12)} matches upstream github-main.`;
    } else {
      comparison = 'different';
      message = `Installed commit ${installInfo.installedCommit.slice(0, 12)} differs from upstream github-main ${shortUpstream}.`;
    }
    return {
      exitCode: 0,
      result: {
        installMethod: installInfo.installMethod,
        channel,
        channelSource,
        endpoint,
        installedVersion: options.installedVersion,
        ...(installInfo.installedCommit === undefined ? {} : { installedCommit: installInfo.installedCommit }),
        ...(installInfo.dirtyCheckout === undefined ? {} : { dirtyCheckout: installInfo.dirtyCheckout }),
        observedUpstream: upstreamSha,
        comparison,
        checkedAt,
        message,
        instructions: comparison === 'equal'
          ? []
          : buildInstructions(installInfo.installMethod, channel, options.svegaRoot, installInfo.dirtyCheckout),
      },
    };
  }

  const upstreamVersion = isPlainObject(parsed) && typeof parsed.version === 'string'
    ? parsed.version.trim()
    : undefined;
  const cmp = upstreamVersion === undefined ? undefined : compareSemver(options.installedVersion, upstreamVersion);
  if (upstreamVersion === undefined || cmp === undefined) {
    const detail = 'npm registry response did not contain a valid semver version';
    return {
      exitCode: 1,
      result: {
        installMethod: installInfo.installMethod,
        channel,
        channelSource,
        endpoint,
        installedVersion: options.installedVersion,
        ...(installInfo.installedCommit === undefined ? {} : { installedCommit: installInfo.installedCommit }),
        ...(installInfo.dirtyCheckout === undefined ? {} : { dirtyCheckout: installInfo.dirtyCheckout }),
        comparison: 'unknown',
        checkedAt,
        message: `Could not check upstream: ${detail}.`,
        instructions: buildInstructions(installInfo.installMethod, channel, options.svegaRoot, installInfo.dirtyCheckout),
        error: detail,
      },
    };
  }

  const comparison: RemoteVersionComparison = cmp === 0
    ? 'equal'
    : cmp < 0
      ? 'newer-available'
      : 'ahead';
  const message = comparison === 'equal'
    ? `Installed version v${options.installedVersion} matches npm latest (v${upstreamVersion}).`
    : comparison === 'newer-available'
      ? `Newer version available on npm: v${upstreamVersion} (installed v${options.installedVersion}).`
      : `Installed version v${options.installedVersion} is ahead of npm latest (v${upstreamVersion}).`;

  return {
    exitCode: 0,
    result: {
      installMethod: installInfo.installMethod,
      channel,
      channelSource,
      endpoint,
      installedVersion: options.installedVersion,
      ...(installInfo.installedCommit === undefined ? {} : { installedCommit: installInfo.installedCommit }),
      ...(installInfo.dirtyCheckout === undefined ? {} : { dirtyCheckout: installInfo.dirtyCheckout }),
      observedUpstream: upstreamVersion,
      comparison,
      checkedAt,
      message,
      instructions: comparison === 'newer-available'
        ? buildInstructions(installInfo.installMethod, channel, options.svegaRoot, installInfo.dirtyCheckout)
        : [],
    },
  };
}

export function formatRemoteVersionText(result: RemoteVersionCheckResult): string {
  const lines = [
    `Vega remote check (v${result.installedVersion})`,
    `Install method: ${result.installMethod}`,
    `Channel: ${result.channel} (${result.channelSource})`,
  ];
  if (result.installedCommit !== undefined) {
    lines.push(`Installed commit: ${result.installedCommit.slice(0, 12)}${result.dirtyCheckout ? ' (dirty checkout)' : ''}`);
  }
  if (result.observedUpstream !== undefined) {
    const display = result.channel === 'github-main'
      ? result.observedUpstream.slice(0, 12)
      : `v${result.observedUpstream}`;
    lines.push(`Upstream: ${display}`);
  }
  lines.push(`Status: ${result.comparison} — ${result.message}`);
  if (result.instructions.length > 0) {
    lines.push('Update instructions:');
    for (const line of result.instructions) {
      lines.push(`  ${line}`);
    }
  }
  return lines.join('\n');
}
