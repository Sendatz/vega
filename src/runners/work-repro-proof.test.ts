import assert from 'node:assert/strict';
import test from 'node:test';
import { applyRepro, createWork } from '../core/work.js';
import type { ReproRerun } from '../core/repro-proof.js';
import type { GateReport, WorkItem } from '../types.js';
import { runWorkGate } from './work.js';

const BASE_SHA = 'a'.repeat(40);
const LATER_BASE_SHA = 'd'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);
const TREE_SHA = 'c'.repeat(40);
const COMMAND = ['node', '-e', 'process.exit(1)'];
const REPORT: GateReport = {
  stack: 'generic',
  worktreeRoot: '/tmp/wt',
  baseSha: BASE_SHA,
  status: 'pass',
  totalDurationMs: 1,
  checks: [],
};

function newItem(kind: 'bug' | 'change' = 'bug'): WorkItem {
  return createWork({
    title: 'Repro proof',
    kind,
    ownerId: 'ana',
    binding: { ownership: 'vega', worktreeRoot: '/tmp/wt', branch: 'svega/work-w1', baseRef: 'main', baseSha: BASE_SHA },
  }, 'w1', '2026-01-01T00:00:00.000Z');
}

function recordedBug(baseSha = BASE_SHA): WorkItem {
  return applyRepro(newItem(), {
    command: COMMAND,
    exitCode: 1,
    timedOut: false,
    stdoutDigest: 'a'.repeat(64),
    stderrDigest: 'b'.repeat(64),
    baseSha,
    isolated: false,
    durationMs: 1,
  }, false, '2026-01-01T00:00:00.000Z');
}

function rerun(overrides: Partial<ReproRerun['run']> = {}): ReproRerun {
  return {
    run: {
      command: COMMAND,
      exitCode: 0,
      timedOut: false,
      stdoutDigest: 'e'.repeat(64),
      stderrDigest: 'f'.repeat(64),
      baseSha: BASE_SHA,
      isolated: false,
      durationMs: 1,
      ...overrides,
    },
    stdoutTruncated: false,
    stderrTruncated: false,
    execution: { status: 'success' },
  };
}

async function gate(item: WorkItem, rerunRepro?: () => Promise<ReproRerun>, baseSha = BASE_SHA, recordedBaseIsAncestor?: boolean) {
  return runWorkGate({
    item,
    headSha: HEAD_SHA,
    baseSha,
    ...(recordedBaseIsAncestor === undefined ? {} : { recordedBaseIsAncestor }),
    policyHash: '1'.repeat(64),
    snapshot: async () => TREE_SHA,
    check: async () => REPORT,
    ...(rerunRepro === undefined ? {} : { rerunRepro }),
  });
}

test('bug work requires both a recorded proof and a rerun', async () => {
  const missingBoth = await gate(newItem());
  assert.equal(missingBoth.passed, false);
  assert.match(missingBoth.reason ?? '', /recorded proof missing/);
  assert.match(missingBoth.reason ?? '', /rerun missing/);

  const missingRerun = await gate(recordedBug());
  assert.equal(missingRerun.passed, false);
  assert.match(missingRerun.reason ?? '', /rerun missing/);
});

test('a supplied rerun without a recorded proof cannot satisfy a change gate', async () => {
  const outcome = await gate(newItem('change'), async () => rerun());
  assert.equal(outcome.passed, false);
  assert.match(outcome.reason ?? '', /recorded proof missing/);
});

test('a recorded proof requires the same command and isolation on rerun', async () => {
  const commandMismatch = await gate(recordedBug(), async () => rerun({ command: ['node', '-e', 'process.exit(0)'] }));
  assert.equal(commandMismatch.passed, false);
  assert.match(commandMismatch.reason ?? '', /repro: command/);

  const isolationMismatch = await gate(recordedBug(), async () => rerun({ isolated: true }));
  assert.equal(isolationMismatch.passed, false);
  assert.match(isolationMismatch.reason ?? '', /repro: isolation/);
});

test('a rerun must use the gate base even when the recorded base is its ancestor', async () => {
  const wrongGateBase = await gate(recordedBug(), async () => rerun({ baseSha: BASE_SHA }), LATER_BASE_SHA, true);
  assert.equal(wrongGateBase.passed, false);
  assert.match(wrongGateBase.reason ?? '', /repro: base/);

  const provenAdvance = await gate(recordedBug(), async () => rerun({ baseSha: LATER_BASE_SHA }), LATER_BASE_SHA, true);
  assert.equal(provenAdvance.passed, true);
});

test('a later recorded base cannot be used to rerun against an earlier gate base', async () => {
  const outcome = await gate(recordedBug(LATER_BASE_SHA), async () => rerun({ baseSha: BASE_SHA }), BASE_SHA, false);
  assert.equal(outcome.passed, false);
  assert.match(outcome.reason ?? '', /repro: base/);
});

test('repro proof evidence is not persisted beyond the rerun digests', async () => {
  const outcome = await gate(recordedBug(), async () => rerun());
  assert.equal(outcome.passed, true);
  assert.deepEqual(outcome.proof.reproRerun, {
    exitCode: 0,
    stdoutDigest: 'e'.repeat(64),
    stderrDigest: 'f'.repeat(64),
  });
});
