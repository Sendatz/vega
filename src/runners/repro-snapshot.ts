import { createHash } from 'node:crypto';
import { planReproInputs, type ReproInputPlan, type ReproTarget } from '../core/repro-inputs.js';
import type { GateProof, ReproProof } from '../types.js';

type ReadSources = (sha: string, paths: readonly string[]) => Promise<ReadonlyMap<string, string>>;

interface ReproSnapshotInput {
  readonly manifest: Uint8Array;
  readonly approvedSha256: string | undefined;
  readonly target: ReproTarget & { readonly treeSha: string };
  readonly repro: ReproProof | undefined;
  readonly gate: GateProof | undefined;
  readonly acceptanceSource: string | undefined;
  readonly read: ReadSources;
}

export type ReproSnapshot =
  | { readonly kind: 'hold'; readonly reason: string }
  | {
      readonly kind: 'ready';
      readonly plan: ReproInputPlan;
      readonly baseImplementation: string;
      readonly implementation: string;
      readonly regression: string;
      readonly helper: string;
      readonly acceptance: string;
    };

const NONZERO_HEX = /^(?!0+$)[0-9a-f]+$/;
const SHA256 = /^[0-9a-f]{64}$/;
const NUL_OR_LONE_SURROGATE = /[\0\p{Cs}]/u;

function hold(reason: string): ReproSnapshot {
  return { kind: 'hold', reason };
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function isExactText(text: string): boolean {
  return typeof text === 'string' && text !== '' && !NUL_OR_LONE_SURROGATE.test(text);
}

function reproGap(repro: ReproProof | undefined, plan: ReproInputPlan): string | undefined {
  if (!repro) return 'repro-missing';
  const { baseSha, isolated, command, expectation, exitCode, stdoutDigest, stderrDigest } = repro;
  if (baseSha !== plan.baseSha || isolated !== plan.isolated || command.length !== plan.command.length
    || plan.command.some((item, index) => item !== command[index])) return 'repro-stale';
  if (expectation !== 'fail' || !Number.isSafeInteger(exitCode) || exitCode <= 0
    || exitCode === 126 || exitCode === 127) return 'repro-not-failing';
  return SHA256.test(stdoutDigest) && SHA256.test(stderrDigest) ? undefined : 'repro-output-invalid';
}

function gateGap(gate: GateProof | undefined, plan: ReproInputPlan, treeSha: string): string | undefined {
  if (!gate) return 'gate-missing';
  if (gate.baseSha !== plan.baseSha || gate.headSha !== plan.headSha || gate.treeSha !== treeSha) return 'gate-stale';
  const rerun = gate.reproRerun;
  return rerun && rerun.exitCode === 0 && SHA256.test(rerun.stdoutDigest) && SHA256.test(rerun.stderrDigest)
    ? undefined
    : 'gate-rerun-invalid';
}

async function readCopy(
  read: ReadSources,
  sha: string,
  paths: readonly string[],
): Promise<ReadonlyMap<string, string> | undefined> {
  try {
    return new Map(await read(sha, paths));
  } catch {
    return undefined;
  }
}

export async function prepareReproSnapshot(input: ReproSnapshotInput): Promise<ReproSnapshot> {
  const { target, acceptanceSource: acceptance, read } = input;
  const planned = planReproInputs(input.manifest, input.approvedSha256, target);
  if (planned.kind === 'hold') return planned;
  const { plan } = planned;
  const { treeSha } = target;
  if (treeSha.length !== plan.headSha.length || !NONZERO_HEX.test(treeSha)) return hold('tree-invalid');

  const gap = reproGap(input.repro, plan) ?? gateGap(input.gate, plan, treeSha);
  if (gap !== undefined) return hold(gap);

  if (acceptance === undefined) return hold('acceptance-missing');
  if (!isExactText(acceptance)) return hold('acceptance-text-invalid');
  if (sha256(acceptance) !== plan.acceptance.sha256) return hold('acceptance-mismatch');

  const base = await readCopy(read, plan.baseSha, [plan.implementation.path, plan.regression.path, plan.helper.path]);
  if (!base) return hold('base-unreadable');
  const baseImplementation = base.get(plan.implementation.path);
  const regression = base.get(plan.regression.path);
  const helper = base.get(plan.helper.path);
  if (base.size !== 3 || baseImplementation === undefined || regression === undefined || helper === undefined) {
    return hold('base-files-unexpected');
  }
  if (![baseImplementation, regression, helper].every(isExactText)) return hold('base-text-invalid');
  if (sha256(regression) !== plan.regression.sha256) return hold('regression-mismatch');
  if (sha256(helper) !== plan.helper.sha256) return hold('helper-mismatch');

  const head = await readCopy(read, plan.headSha, [plan.implementation.path]);
  if (!head) return hold('head-unreadable');
  const implementation = head.get(plan.implementation.path);
  if (head.size !== 1 || implementation === undefined) return hold('head-files-unexpected');
  if (!isExactText(implementation)) return hold('head-text-invalid');
  if (sha256(implementation) !== plan.implementation.sha256) return hold('implementation-mismatch');

  return { kind: 'ready', plan, baseImplementation, implementation, regression, helper, acceptance };
}
