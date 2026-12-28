import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type test from 'node:test';
import { inProcessCliWorkExecutor } from './cli-test-runner.test.fixture.js';
import { tryCommitAllLooseSync } from './core/git.js';
import { defaultWorkStorePath } from './core/work.js';
import { immediateWorkExecResult, markImmediateWorkExecutor, type WorkExecutor } from './runners/work.js';
import { makeFixture, type RepoFixture } from './work-cli-merge.test.fixture.js';

export type GhBehavior = 'batch' | 'fail' | 'change' | 'unreachable' | 'mismatched' | 'partial'
  | 'logged-out' | 'no-remote' | 'non-github' | 'repo-partial' | 'repo-malformed' | 'malformed' | 'hanging';

export const DISCOVERY_FAILURES: readonly string[] = ['absent', 'unreachable', 'logged-out', 'no-remote', 'non-github'];

interface GhReply {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface GhScenario {
  readonly repo: GhReply;
  readonly graphql?: (branches: readonly string[]) => GhReply;
  readonly pr?: GhReply;
  readonly retitlesTask?: true;
}

function reply(exitCode: number, stdout = '', stderr = ''): GhReply {
  return { exitCode, stdout, stderr };
}

function pullRequests(branches: readonly string[], mergedBranch?: string): GhReply {
  const head = 'a'.repeat(40);
  const entries = branches.map((branch, index) => [`q${index}`, {
    nodes: branch !== mergedBranch ? [] : [{
      number: 5,
      state: 'MERGED',
      headRefOid: head,
      headRefName: branch,
      mergedAt: '2026-01-01T00:00:00Z',
      mergeCommit: { oid: head },
      isCrossRepository: false,
      baseRepository: { nameWithOwner: 'org/repo' },
      commits: { nodes: [{ commit: { oid: head, statusCheckRollup: null } }] },
    }],
    pageInfo: { hasNextPage: false },
  }] as const);
  return reply(0, JSON.stringify({ data: { repository: { nameWithOwner: 'org/repo', ...Object.fromEntries(entries) } } }));
}

const REFUSED = reply(1, '', 'unexpected gh call\n');
const REPO = reply(0, JSON.stringify({ nameWithOwner: 'org/repo', url: 'https://github.com/org/repo' }));
const OFFLINE = reply(1, '', 'error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com\n');

const GH_SCENARIOS: Readonly<Record<GhBehavior, GhScenario>> = {
  batch: { repo: REPO, graphql: pullRequests },
  mismatched: { repo: REPO, graphql: (branches) => pullRequests(branches, 'svega/task-1') },
  change: { repo: REPO, graphql: pullRequests, pr: reply(1), retitlesTask: true },
  fail: { repo: REPO, graphql: () => reply(1, '', 'offline') },
  partial: { repo: REPO, graphql: () => OFFLINE },
  malformed: { repo: REPO, graphql: () => reply(0, 'not json') },
  unreachable: { repo: OFFLINE, graphql: () => OFFLINE, pr: OFFLINE },
  'logged-out': { repo: reply(4, '', 'To get started with GitHub CLI, please run:  gh auth login\n') },
  'no-remote': { repo: reply(1, '', 'no git remotes found\n') },
  'non-github': { repo: reply(1, '', 'none of the git remotes configured for this repository point to a known GitHub host\n') },
  'repo-partial': { repo: reply(1, '{"nameWithOwner":', 'HTTP 502\n') },
  'repo-malformed': { repo: reply(0, 'not json') },
  hanging: { repo: REPO },
};

function retitleFirstTask(storePath: string): void {
  const store = JSON.parse(readFileSync(storePath, 'utf8')) as { items: Array<{ title: string }> };
  if (store.items[0] !== undefined) store.items[0].title = 'Changed during observation';
  writeFileSync(storePath, `${JSON.stringify(store, null, 2)}\n`);
}

export function githubExecutor(
  fx: RepoFixture,
  behavior: GhBehavior,
  onGraphql?: (branches: readonly string[]) => void,
): WorkExecutor {
  const scenario = GH_SCENARIOS[behavior];
  let retitlePending = scenario.retitlesTask === true;
  return markImmediateWorkExecutor((command, args, options) => {
    if (command !== 'gh') return inProcessCliWorkExecutor(command, args, options);
    const request = `${args[0] ?? ''} ${args[1] ?? ''}`;
    if (retitlePending && (request === 'repo view' || request === 'pr view')) {
      retitlePending = false;
      retitleFirstTask(defaultWorkStorePath(fx.stateDir()));
    }
    let answer = REFUSED;
    if (request === 'repo view') answer = scenario.repo;
    if (request === 'pr view') answer = scenario.pr ?? REFUSED;
    if (request === 'api graphql') {
      const branches = args.filter((arg) => /^b\d+=/.test(arg)).map((arg) => arg.slice(arg.indexOf('=') + 1));
      onGraphql?.(branches);
      answer = scenario.graphql?.(branches) ?? REFUSED;
    }
    return immediateWorkExecResult({
      exitCode: answer.exitCode,
      signal: null,
      timedOut: false,
      stdout: Buffer.from(answer.stdout),
      stderr: Buffer.from(answer.stderr),
      durationMs: 0,
    });
  });
}

export async function makeMergedObsPoolFixture(t: test.TestContext): Promise<RepoFixture> {
  const fx = makeFixture(t, { 'search.js': 'export const empty = null;\n' });
  assert.equal((await fx.run(['task', 'add', 'First task', '--change', '--owner', 'ana'])).code, 0);
  assert.equal((await fx.run(['task', 'add', 'Second task', '--change', '--owner', 'ana'])).code, 0);
  const reproArgs = process.platform !== 'win32'
    ? ['/bin/sh', '-c', 'PATH=/usr/bin:/bin; grep -Eq "^export const empty = (null|\\[\\]);$" search.js && printf "TAP version 13\\n# Subtest: loads\\nok 1 - loads\\n  ---\\n  duration_ms: 0.1\\n  type: \x27test\x27\\n  ...\\n1..1\\n# tests 1\\n# suites 0\\n# pass 1\\n# fail 0\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n"']
    : [process.execPath, '-e', "require('node:test')('loads', async () => { await import('./search.js'); });"];
  const reproduced = await fx.run(['task', 'reproduce', 'task-1', '--accept-passing-base', '--', ...reproArgs]);
  assert.equal(reproduced.code, 0, reproduced.stderr);
  const storePath = defaultWorkStorePath(fx.stateDir());
  const added = JSON.parse(readFileSync(storePath, 'utf8')) as { readonly items: readonly { readonly binding: { readonly worktreeRoot: string } }[] };
  const worktree = added.items[0]?.binding.worktreeRoot ?? '';
  writeFileSync(join(worktree, 'search.js'), 'export const empty = [];\n');
  if (tryCommitAllLooseSync(worktree, { message: 'change' }) === undefined) {
    fx.git(worktree, 'commit', '-am', 'change');
  }
  assert.equal((await fx.run(['task', 'run-checks', 'task-1'])).code, 0);
  assert.equal((await fx.run(['task', 'record-review', 'task-1', '--pass', '--by', 'reviewer', '--evidence', 'ok'])).code, 0);
  fx.git(fx.repo, 'merge', '--ff-only', 'svega/task-1');
  return fx;
}

export async function assertLocalMergeBehavior(
  t: test.TestContext,
  gh: 'absent' | Exclude<GhBehavior, 'batch' | 'fail' | 'change' | 'hanging'>,
): Promise<void> {
  const merged = DISCOVERY_FAILURES.includes(gh);
  const fx = await makeMergedObsPoolFixture(t);
  const storePath = defaultWorkStorePath(fx.stateDir());
  const options = gh === 'absent' ? { env: fx.env } : { workExecutor: githubExecutor(fx, gh) };

  const next = await fx.run(['task', 'next', '--json'], options);
  assert.equal(next.code, 0, next.stderr);
  const actions = JSON.parse(next.stdout) as readonly { readonly id: string; readonly actor: string; readonly action: string; readonly command?: string }[];
  assert.ok(actions.some(({ id }) => id === 'task-2'));
  assert.equal(actions.some(({ id }) => id === 'task-1'), !merged);
  assert.ok(actions.every(({ command }) => !/pr create|task merge/.test(command ?? '')));
  if (!merged) {
    const held = actions.find(({ id }) => id === 'task-1');
    assert.equal(held?.actor, 'none');
    assert.equal(held?.command, undefined);
    assert.match(held?.action ?? '', /unavailable.*retry/i);
  }

  const status = await fx.run(['task', 'status', '--json'], options);
  assert.equal(status.code, 0, status.stderr);
  const value = JSON.parse(status.stdout) as { readonly remote: { readonly available: boolean } };
  assert.equal(value.remote.available, false);
  const stored = JSON.parse(readFileSync(storePath, 'utf8')) as { readonly items: readonly { readonly stage: string }[] };
  assert.equal(stored.items[0]?.stage, merged ? 'merged' : 'review-passed');
  assert.notEqual(stored.items[1]?.stage, 'merged');
}
