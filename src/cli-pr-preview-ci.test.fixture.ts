import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { recordedGh, requiredCiReply, type GhReply } from './cli-required-ci-reader.test.fixture.js';
import { makeFixture } from './work-cli-git.test.fixture.js';

export const SPELLINGS = [['pr', 'check-merge'], ['land', 'check']] as const;
const STALE = 'c'.repeat(40);

export interface Scenario {
  readonly required?: boolean;
  readonly conclusion?: string;
  readonly pending?: boolean;
  readonly emptyRuns?: boolean;
  readonly runHead?: string;
  readonly prHead?: string;
  readonly repoReadable?: boolean;
  readonly runsReadable?: boolean;
}

export interface Case extends Scenario {
  readonly name: string;
  readonly hold?: { readonly kind: string; readonly checks?: readonly string[] };
}

export const CASES: readonly Case[] = [
  { name: 'required success' },
  { name: 'explicitly no required checks', required: false },
  { name: 'missing run', emptyRuns: true, hold: { kind: 'ci-unconfirmed', checks: ['unit'] } },
  { name: 'cancelled run', conclusion: 'CANCELLED', hold: { kind: 'ci-unconfirmed', checks: ['unit'] } },
  { name: 'failed run', conclusion: 'FAILURE', hold: { kind: 'ci-failed', checks: ['unit'] } },
  { name: 'pending run', pending: true, hold: { kind: 'ci-pending', checks: ['unit'] } },
  { name: 'runs for another commit', runHead: STALE, hold: { kind: 'ci-unreadable' } },
  { name: 'PR head moved', prHead: STALE, hold: { kind: 'ci-unreadable' } },
  { name: 'unreadable repository', repoReadable: false, hold: { kind: 'ci-unreadable' } },
  { name: 'unreadable runs', runsReadable: false, hold: { kind: 'ci-unreadable' } },
];

const UNAVAILABLE: GhReply = { exitCode: 1, stdout: '', stderr: 'unavailable' };

function fakeGh(trunk: string, head: string) {
  let current: ReturnType<typeof recordedGh> | undefined;
  return {
    options: (scenario: Scenario) => {
      current = recordedGh(args => requiredCiReply(args, {
        ...scenario, trunk, head,
        unreadable: {
          repo: scenario.repoReadable === false ? UNAVAILABLE : undefined,
          runs: scenario.runsReadable === false ? UNAVAILABLE : undefined,
        },
      }));
      return { workExecutor: current.workExecutor };
    },
    calls: () => current?.readCalls() ?? [],
  };
}

function snapshot(root: string): string {
  return readdirSync(root, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name)).map((entry) => {
    const path = join(root, entry.name);
    return entry.isDirectory() ? `${entry.name}/${snapshot(path)}` : `${entry.name}:${readFileSync(path).toString('base64')}`;
  }).join('\n');
}

export async function reviewed(t: TestContext, prRef: string) {
  const fx = makeFixture(t, { 'app.js': 'export const value = 1;\n' });
  fx.git(fx.repo, 'checkout', '-b', 'topic');
  writeFileSync(join(fx.repo, 'app.js'), 'export const value = 2;\n');
  fx.git(fx.repo, 'commit', '-am', 'change value');
  const record = await fx.run(['verdict', 'record', '--pr', prRef, '--owner', 'builder', '--verifier', 'reviewer',
    '--decision', 'pass', '--summary', 'Verified expected result', '--evidence', 'Value checked at the committed head']);
  assert.equal(record.code, 0, record.stderr);
  const gh = fakeGh(fx.git(fx.repo, 'rev-parse', 'main'), fx.git(fx.repo, 'rev-parse', 'HEAD'));
  return { fx, gh };
}

function assertReadOnly(calls: readonly string[][]): void {
  assert.ok(calls.every(call => call[0] === 'api' || (call[1] === 'view' && (call[0] === 'repo' || call[0] === 'pr'))),
    JSON.stringify(calls));
  assert.ok(calls.every(call => !call.includes('--method') && !call.includes('--input')), JSON.stringify(calls));
}

export async function runPreviewCases(t: TestContext, slice: readonly Case[]): Promise<void> {
  const { fx, gh } = await reviewed(t, '42');
  const before = snapshot(fx.stateDir());
  for (const scenario of slice) {
    for (const spelling of SPELLINGS) {
      const label = `${scenario.name}: ${spelling.join(' ')}`;
      const options = gh.options(scenario);
      const json = await fx.run([...spelling, '--pr', '42', '--json'], options);
      assert.equal(json.code, scenario.hold === undefined ? 0 : 1, `${label}: ${json.stdout}${json.stderr}`);
      const out = JSON.parse(json.stdout) as {
        action: string; impact?: unknown; reasons: string[];
        hold?: { kind: string; reason?: string; checks?: string[] };
      };
      assert.equal(out.action, scenario.hold === undefined ? 'merge' : 'hold-required-ci', label);
      assert.equal(out.impact, undefined, label);
      assert.ok(Array.isArray(out.reasons), label);
      assert.equal(out.hold?.kind, scenario.hold?.kind, label);
      assert.deepEqual(out.hold?.checks, scenario.hold?.checks, label);
      assertReadOnly(gh.calls());

      const text = await fx.run([...spelling, '--pr', '42'], options);
      assert.equal(text.code, json.code, `${label}: ${text.stderr}`);
      if (scenario.hold === undefined) {
        assert.match(text.stdout, /^Trunk impact: merge$/m, label);
      } else {
        assert.match(text.stdout, /^Trunk impact: hold-required-ci$/m, label);
        assert.doesNotMatch(text.stdout, /Trunk impact: merge|pr merge|land merge|task merge/, label);
        assert.match(text.stdout, /^Required CI: /m, label);
        for (const check of scenario.hold.checks ?? []) assert.ok(text.stdout.includes(check), label);
        if (out.hold?.reason !== undefined) assert.ok(text.stdout.includes(out.hold.reason), label);
      }
      assertReadOnly(gh.calls());
      assert.equal(snapshot(fx.stateDir()), before, `${label}: state changed`);
      assert.equal(fx.git(fx.repo, 'status', '--porcelain'), '', `${label}: worktree changed`);
    }
  }
}
