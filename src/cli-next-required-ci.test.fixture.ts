import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { answer, recordedGh, requiredCiReply, type GhReply } from './cli-required-ci-reader.test.fixture.js';
import { defaultWorkStorePath } from './core/work.js';
import { makeFixture } from './work-cli.test.fixture.js';

const SHA = /^[0-9a-f]{40}$/;
const APP_PROBE = `import test from 'node:test';
import assert from 'node:assert/strict';
test('app.js exports a positive integer value', async () => {
  const { value } = await import('./app.js');
  assert.ok(Number.isSafeInteger(value) && value > 0);
});`;

export interface Scenario {
  readonly name: string;
  readonly required?: boolean;
  readonly repoReadable?: boolean;
  readonly prReadable?: boolean;
  readonly branchReadable?: boolean;
  readonly runsReadable?: boolean;
  readonly emptyRuns?: boolean;
  readonly runHead?: string;
  readonly appId?: number;
  readonly conclusion?: string;
  readonly expectedCommand: boolean;
  readonly expectedCheckCalls: number;
  readonly expectedReason?: string;
  readonly expectedNext?: { readonly action: string; readonly command: string };
  readonly expectedDetail?: string;
}

export const NEXT_SCENARIOS: readonly Scenario[] = [
  { name: 'required success', expectedCommand: true, expectedCheckCalls: 3 },
  { name: 'explicitly empty rules', required: false, expectedCommand: true, expectedCheckCalls: 2 },
  { name: 'cancelled run', conclusion: 'CANCELLED', expectedCommand: false, expectedCheckCalls: 3, expectedReason: 'required checks are unconfirmed' },
  { name: 'no runs', emptyRuns: true, expectedCommand: false, expectedCheckCalls: 3, expectedReason: 'required checks are unconfirmed' },
  { name: 'wrong app', appId: 999, expectedCommand: false, expectedCheckCalls: 3, expectedReason: 'required CI data is unreadable' },
  { name: 'unreadable runs', runsReadable: false, expectedCommand: false, expectedCheckCalls: 3, expectedReason: 'required CI data is unreadable' },
  { name: 'unreadable list', branchReadable: false, expectedCommand: false, expectedCheckCalls: 2, expectedReason: 'required CI data is unreadable' },
  { name: 'wrong head', runHead: 'c'.repeat(40), expectedCommand: false, expectedCheckCalls: 3 },
  { name: 'unreadable repository', repoReadable: false, expectedCommand: false, expectedCheckCalls: 0, expectedReason: 'required CI data is unreadable' },
  { name: 'already queued', expectedCommand: false, expectedCheckCalls: 0,
    expectedNext: { action: 'wait for merge (queued)', command: 'svega task status' } },
  { name: 'missing PR', prReadable: false, expectedCommand: false, expectedCheckCalls: 0,
    expectedNext: { action: 'open a pull request for svega/task-1', command: 'gh pr create --head svega/task-1' } },
];

export const PREVIEW_SCENARIOS: readonly Scenario[] = [
  { name: 'required success', expectedCommand: true, expectedCheckCalls: 3 },
  { name: 'explicitly empty rules', required: false, expectedCommand: true, expectedCheckCalls: 2 },
  { name: 'cancelled run', conclusion: 'CANCELLED', expectedCommand: false, expectedCheckCalls: 3, expectedReason: 'required checks are unconfirmed', expectedDetail: 'unit' },
  { name: 'failing run', conclusion: 'FAILURE', expectedCommand: false, expectedCheckCalls: 3, expectedReason: 'required checks failed', expectedDetail: 'unit' },
  { name: 'no runs', emptyRuns: true, expectedCommand: false, expectedCheckCalls: 3, expectedReason: 'required checks are unconfirmed', expectedDetail: 'unit' },
  { name: 'unreadable runs', runsReadable: false, expectedCommand: false, expectedCheckCalls: 3, expectedReason: 'required CI data is unreadable', expectedDetail: 'Check result pages are malformed or incomplete.' },
];

const NO_PULL_REQUEST: GhReply = { exitCode: 1, stdout: '', stderr: 'no pull requests found' };

function fakeGh(trunk: string, head: string, scenario: Scenario) {
  const missingPr = scenario.prReadable === false ? NO_PULL_REQUEST : undefined;
  return recordedGh((args) => {
    if (isDeepStrictEqual(args, ['pr', 'view', 'svega/task-1', '--json', 'number,state,headRefOid,mergedAt,mergeCommit,statusCheckRollup'])) {
      return missingPr ?? answer({ number: 42, state: 'OPEN', headRefOid: head, mergedAt: null, mergeCommit: null, statusCheckRollup: [] });
    }
    return requiredCiReply(args, {
      ...scenario, trunk, head,
      unreadable: {
        repo: scenario.repoReadable === false ? answer({ nameWithOwner: 'wrong/repo' }) : undefined,
        pr: missingPr,
        branch: scenario.branchReadable === false ? { exitCode: 1, stdout: '', stderr: 'branch unavailable' } : undefined,
        runs: scenario.runsReadable === false ? answer(null) : undefined,
      },
    });
  });
}

function stateSnapshot(root: string): string {
  return readdirSync(root, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name)).map((entry) => {
    const path = join(root, entry.name);
    return entry.isDirectory() ? `${entry.name}/${stateSnapshot(path)}` : `${entry.name}:${readFileSync(path).toString('base64')}`;
  }).join('\n');
}

async function seedReviewedTask(t: TestContext, title: string) {
  const fx = makeFixture(t, { 'app.js': 'export const value = 1;\n' });
  const add = await fx.run(['work', 'add', title, '--change', '--owner', 'builder']);
  assert.equal(add.code, 0, add.stderr);
  const storePath = defaultWorkStorePath(fx.stateDir());
  const initial = JSON.parse(readFileSync(storePath, 'utf8')) as { items: { binding: { worktreeRoot: string } }[] };
  const worktree = initial.items[0]?.binding.worktreeRoot;
  assert.ok(worktree);
  const reproduced = await fx.run(['task', 'reproduce', 'task-1', '--accept-passing-base', '--',
    ...(process.platform !== 'win32'
      ? ['/bin/sh', '-c', `PATH=/usr/bin:/bin; grep -Eq "export const value = [1-9]" app.js && printf "TAP version 13\\n# Subtest: app\\nok 1 - app\\n  ---\\n  duration_ms: 0.1\\n  type: 'test'\\n  ...\\n1..1\\n# tests 1\\n# suites 0\\n# pass 1\\n# fail 0\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n"`]
      : [process.execPath, '--test-reporter=tap', '--input-type=module', '-e', APP_PROBE])]);
  assert.equal(reproduced.code, 0, `${reproduced.stdout}\n${reproduced.stderr}`);
  writeFileSync(join(worktree, 'app.js'), 'export const value = 2;\n');
  fx.git(worktree, 'add', '.');
  fx.git(worktree, 'commit', '-m', 'change value');
  assert.equal((await fx.run(['work', 'gate', 'task-1'])).code, 0);
  assert.equal((await fx.run(['work', 'verdict', 'task-1', '--pass', '--by', 'reviewer', '--evidence', 'verified'])).code, 0);
  const trunk = fx.git(worktree, 'rev-parse', 'main');
  const head = fx.git(worktree, 'rev-parse', 'HEAD');
  assert.match(trunk, SHA);
  assert.match(head, SHA);
  const reviewed = JSON.parse(readFileSync(storePath, 'utf8')) as { items: Record<string, unknown>[] };
  const baseline = JSON.stringify({ ...reviewed, items: reviewed.items.map(item => ({ ...item, pr: 42 })) });
  return { fx, storePath, worktree, baseline, trunk, head };
}

export async function runWorkNextScenarios(t: TestContext, scenarios: readonly Scenario[]): Promise<void> {
  const { fx, storePath, worktree, baseline, trunk, head } = await seedReviewedTask(t, 'Observe CI');
  for (const scenario of scenarios) {
    writeFileSync(storePath, baseline);
    if (scenario.name === 'already queued') {
      const store = JSON.parse(readFileSync(storePath, 'utf8')) as { items: Record<string, unknown>[] };
      writeFileSync(storePath, JSON.stringify({ ...store, items: store.items.map(item => ({ ...item, landingPending: { status: 'queued', at: '2026-12-15T00:00:00.000Z' } })) }));
    }
    if (scenario.name === 'missing PR') {
      const store = JSON.parse(readFileSync(storePath, 'utf8')) as { items: Record<string, unknown>[] };
      writeFileSync(storePath, JSON.stringify({ ...store, items: store.items.map(({ pr: _pr, ...item }) => item) }));
    }
    const gh = fakeGh(trunk, head, scenario);
    const json = await fx.run(['work', 'next', '--json'], { workExecutor: gh.workExecutor });
    assert.equal(json.code, 0, `${scenario.name}: ${json.stderr}`);
    const actions = JSON.parse(json.stdout) as { command?: string; action: string }[];
    const action = actions[0];
    assert.ok(action, `${scenario.name}: missing task action`);
    assert.equal(action.command === 'svega task merge task-1', scenario.expectedCommand,
      `${scenario.name}: ${json.stdout} calls=${JSON.stringify(gh.readCalls())}`);
    if (scenario.expectedReason !== undefined) assert.ok(action.action.includes(scenario.expectedReason), `${scenario.name}: ${action.action}`);
    if (scenario.expectedNext !== undefined) {
      assert.deepEqual({ action: action.action, command: action.command }, scenario.expectedNext, `${scenario.name}: next action`);
    }
    const readCalls = gh.readCalls();
    assert.equal(readCalls.filter(call => call[0] === 'api').length, scenario.expectedCheckCalls, `${scenario.name}: API reads`);
    assert.ok(readCalls.every(call => call[0] === 'api' || (call[0] === 'repo' && call[1] === 'view') || (call[0] === 'pr' && call[1] === 'view')),
      `${scenario.name}: unexpected or mutating gh operation`);
    assert.ok(readCalls.filter(call => call[0] === 'api').every(call => {
      const methodIndex = call.indexOf('--method');
      return (methodIndex < 0 || call[methodIndex + 1] === 'GET') && !call.includes('--input');
    }), `${scenario.name}: API write blocked`);
    const text = await fx.run(['work', 'next'], { workExecutor: gh.workExecutor });
    assert.equal(text.code, 0, `${scenario.name}: ${text.stderr}`);
    assert.equal(text.stdout.includes('svega task merge task-1'), scenario.expectedCommand, `${scenario.name}: text output`);
    if (scenario.expectedNext !== undefined) {
      assert.ok(text.stdout.includes(scenario.expectedNext.action), `${scenario.name}: ${text.stdout}`);
      assert.ok(text.stdout.includes(scenario.expectedNext.command), `${scenario.name}: ${text.stdout}`);
    }
    assert.equal(fx.git(worktree, 'status', '--porcelain'), '', `${scenario.name}: worktree changed`);
  }
}

export async function runCheckMergeScenarios(t: TestContext, scenarios: readonly Scenario[]): Promise<void> {
  const { fx, storePath, worktree, baseline, trunk, head } = await seedReviewedTask(t, 'Preview CI');
  writeFileSync(storePath, baseline);
  for (const scenario of scenarios) {
    const gh = fakeGh(trunk, head, scenario);
    const before = readFileSync(storePath, 'utf8');
    const beforeState = stateSnapshot(fx.stateDir());
    const json = await fx.run(['work', 'check-merge', 'task-1', '--mode', 'full', '--json'], { workExecutor: gh.workExecutor });
    assert.equal(json.code, scenario.expectedCommand ? 0 : 1, `${scenario.name}: ${json.stderr}`);
    const preview = JSON.parse(json.stdout) as { next: string; impact: { action: string }; hold?: { kind: string; reason?: string; checks?: string[] } };
    assert.equal(preview.impact.action, scenario.expectedCommand ? 'merge' : 'hold-required-ci', scenario.name);
    assert.equal(preview.next.includes('svega task merge task-1'), scenario.expectedCommand, `${scenario.name}: ${preview.next}`);
    if (!scenario.expectedCommand) {
      assert.ok(preview.hold, `${scenario.name}: ${json.stdout}`);
      assert.equal(preview.hold.kind, scenario.conclusion === 'FAILURE' ? 'ci-failed' : scenario.runsReadable === false ? 'ci-unreadable' : 'ci-unconfirmed');
      assert.ok(preview.next.includes(scenario.expectedReason ?? ''), `${scenario.name}: ${preview.next}`);
      assert.ok(preview.next.includes(scenario.expectedDetail ?? ''), `${scenario.name}: ${preview.next}`);
      if (scenario.conclusion === 'FAILURE') assert.deepEqual(preview.hold.checks, ['unit']);
      if (scenario.runsReadable === false) assert.equal(preview.hold.reason, scenario.expectedDetail);
    }
    const readCalls = gh.readCalls();
    assert.equal(readCalls.filter(call => call[0] === 'api').length, scenario.expectedCheckCalls, `${scenario.name}: API reads ${json.stdout} calls=${JSON.stringify(readCalls)}`);
    assert.ok(readCalls.every(call => call[0] === 'api' || (call[0] === 'repo' && call[1] === 'view') || (call[0] === 'pr' && call[1] === 'view')),
      `${scenario.name}: unexpected or mutating gh operation`);
    assert.equal(readFileSync(storePath, 'utf8'), before, `${scenario.name}: task state changed`);
    assert.equal(stateSnapshot(fx.stateDir()), beforeState, `${scenario.name}: repository state changed`);
    const text = await fx.run(['work', 'check-merge', 'task-1', '--mode', 'full'], { workExecutor: gh.workExecutor });
    assert.equal(text.code, scenario.expectedCommand ? 0 : 1, `${scenario.name}: ${text.stderr}`);
    assert.equal(text.stdout.includes('svega task merge task-1'), scenario.expectedCommand, `${scenario.name}: ${text.stdout}`);
    if (!scenario.expectedCommand) {
      assert.ok(text.stdout.includes(scenario.expectedReason ?? ''), `${scenario.name}: ${text.stdout}`);
      assert.ok(text.stdout.includes(scenario.expectedDetail ?? ''), `${scenario.name}: ${text.stdout}`);
    }
    const allCalls = gh.readCalls();
    assert.ok(allCalls.every(call => call[0] === 'api' || (call[0] === 'repo' && call[1] === 'view') || (call[0] === 'pr' && call[1] === 'view')),
      `${scenario.name}: unexpected or mutating gh operation after text preview`);
    assert.ok(allCalls.filter(call => call[0] === 'api').every(call => {
      const methodIndex = call.indexOf('--method');
      return (methodIndex < 0 || call[methodIndex + 1] === 'GET') && !call.includes('--input');
    }), `${scenario.name}: API write after text preview`);
    assert.equal(readFileSync(storePath, 'utf8'), before, `${scenario.name}: task state changed after text preview`);
    assert.equal(stateSnapshot(fx.stateDir()), beforeState, `${scenario.name}: repository state changed after text preview`);
    assert.equal(fx.git(worktree, 'status', '--porcelain'), '', `${scenario.name}: worktree changed`);
  }
}
