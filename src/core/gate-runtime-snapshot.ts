import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { GateRuntimeCliReceipt, GateRuntimeReceipt } from '../types.js';
import { isGateRuntimeReceipt } from './gate-runtime-receipt.js';
import { measureBundledSkills } from './bundled-skill-identity.js';
import { inspectRuntimeIdentity } from './runtime-identity.js';

export type GateRuntimeSnapshot = Pick<GateRuntimeReceipt, 'cli' | 'bundledSkills'>;

async function captureCli(packageRoot: string, entryFile: string | undefined): Promise<GateRuntimeCliReceipt> {
  if (entryFile === undefined) return { status: 'unavailable' };

  const identity = await inspectRuntimeIdentity(packageRoot, entryFile).catch(() => null);
  if (identity === null) return { status: 'unavailable' };
  if (identity.status !== 'matches') return { status: identity.status };
  if (identity.build === null || identity.entryRealpath === null) return { status: 'invalid' };

  let root: string | null = null;
  try { root = realpathSync(packageRoot); } catch {}
  if (root === null) return { status: 'unavailable' };

  const binEntry = join(root, 'bin', 'svega');
  const distEntry = join(root, 'dist', 'cli.js');
  const entry = identity.entryRealpath === binEntry
    ? 'bin/svega'
    : identity.entryRealpath === distEntry
      ? 'dist/cli.js'
      : null;
  if (entry === null) return { status: 'invalid' };

  return {
    status: 'matches',
    entry,
    buildId: identity.build.buildId,
    modulesSha256: identity.build.modulesSha256,
  };
}

export async function captureGateRuntime(packageRoot: string, entryFile: string | undefined): Promise<GateRuntimeSnapshot> {
  const [cli, bundledSkills] = await Promise.all([
    captureCli(packageRoot, entryFile),
    measureBundledSkills(packageRoot).catch(() => null),
  ]);
  return { cli, bundledSkills };
}

function sameCli(left: GateRuntimeCliReceipt, right: GateRuntimeCliReceipt): boolean {
  if (left.status !== right.status) return false;
  if (left.status !== 'matches' || right.status !== 'matches') return true;
  return left.entry === right.entry
    && left.buildId === right.buildId
    && left.modulesSha256 === right.modulesSha256;
}

function sameSkills(left: GateRuntimeSnapshot['bundledSkills'], right: GateRuntimeSnapshot['bundledSkills']): boolean {
  if (left === null || right === null) return left === right;
  return left.sha256 === right.sha256 && left.files === right.files;
}

function receiptCli(cli: GateRuntimeCliReceipt): GateRuntimeCliReceipt {
  if (cli.status !== 'matches') return { status: cli.status };
  return {
    status: 'matches',
    entry: cli.entry,
    buildId: cli.buildId,
    modulesSha256: cli.modulesSha256,
  };
}

function receiptSkills(skills: GateRuntimeSnapshot['bundledSkills']): GateRuntimeSnapshot['bundledSkills'] {
  return skills === null ? null : { sha256: skills.sha256, files: skills.files };
}

export function buildGateRuntimeReceipt(
  context: {
    readonly baseSha: string;
    readonly headSha: string;
    readonly policyHash: string;
    readonly checkPolicyHash: string;
  },
  before: GateRuntimeSnapshot,
  after: GateRuntimeSnapshot,
): GateRuntimeReceipt {
  const receipt: GateRuntimeReceipt = {
    schemaVersion: 1,
    baseSha: context.baseSha,
    headSha: context.headSha,
    policyHash: context.policyHash,
    checkPolicyHash: context.checkPolicyHash,
    cli: sameCli(before.cli, after.cli) ? receiptCli(before.cli) : { status: 'changed' },
    bundledSkills: sameSkills(before.bundledSkills, after.bundledSkills) ? receiptSkills(before.bundledSkills) : null,
  };
  if (!isGateRuntimeReceipt(receipt)) throw new TypeError('Invalid gate runtime receipt context or snapshot');
  return receipt;
}
