import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { inProcessCliWorkExecutor } from './cli-test-runner.test.fixture.js';
import { tryExecGitSyncInProcess } from './core/git.js';
import { defaultWorkStorePath } from './core/work.js';
import { defaultVerdictLedgerPath } from './core/verdict-ledger.js';
import { immediateWorkExecResult, markImmediateWorkExecutor, type WorkExecutor } from './runners/work.js';
import { envWithoutGh, makeFixture } from './work-cli.test.fixture.js';

export const REJECTED = /This change was already rejected\. Modify the change and run checks again\./;

export interface StoredItem {
  readonly id: string;
  readonly stage: string;
  readonly pr?: number;
  readonly binding: { readonly worktreeRoot: string };
}

interface StandaloneGithub {
  readonly calls: (readonly string[])[];
  branch?: string;
  pr?: number;
}

interface GhReply {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const REFUSED: GhReply = { exitCode: 1, stdout: '', stderr: 'unexpected gh call' };
const UNLINKED: GhReply = { exitCode: 1, stdout: '', stderr: 'no pull requests found' };

function answer(body: unknown): GhReply {
  return { exitCode: 0, stdout: JSON.stringify(body), stderr: '' };
}

function ghReply(
  { branch, pr }: StandaloneGithub,
  args: readonly string[],
  { cwd, env }: Parameters<WorkExecutor>[2],
): GhReply {
  const git = (...gitArgs: string[]) => tryExecGitSyncInProcess(cwd, gitArgs, env)?.trim();
  const asks = (...expected: string[]) => isDeepStrictEqual(args, expected);

  if (!branch || git('symbolic-ref', '--short', 'HEAD') !== branch) return REFUSED;
  const head = git('rev-parse', 'HEAD');
  const trunk = git('rev-parse', 'refs/heads/main');
  if (!head || !trunk) return REFUSED;

  if (
    asks('pr', 'view', branch, '--json', 'number,state,headRefOid')
    || asks('pr', 'view', branch, '--json', 'number,state,headRefOid,mergedAt,mergeCommit,statusCheckRollup')
  ) {
    if (pr === undefined) return UNLINKED;
    return answer({ number: pr, state: 'OPEN', headRefOid: head, mergedAt: null, mergeCommit: null, statusCheckRollup: [] });
  }
  if (pr !== 42 && pr !== 43) return REFUSED;

  if (asks('repo', 'view', '--json', 'defaultBranchRef,nameWithOwner,url')) {
    return answer({
      defaultBranchRef: { name: 'main', target: { oid: trunk } },
      nameWithOwner: 'lab/repo',
      url: 'https://github.com/lab/repo',
    });
  }
  if (asks('pr', 'view', String(pr), '--json', 'state,mergedAt,baseRefName,headRefOid,baseRefOid')) {
    return answer({ state: 'OPEN', mergedAt: null, baseRefName: 'main', headRefOid: head, baseRefOid: trunk });
  }
  if (asks('api', 'repos/lab/repo/branches/main', '--hostname', 'github.com')) {
    return answer({
      name: 'main',
      commit: { sha: trunk },
      protection: { required_status_checks: { contexts: ['unit'], checks: [{ context: 'unit', app_id: 15368 }] } },
    });
  }
  if (asks('api', 'repos/lab/repo/rules/branches/main?per_page=100', '--paginate', '--slurp', '--hostname', 'github.com')) {
    return answer([[]]);
  }
  const query = args[5] ?? '';
  if (query.startsWith('query=query(') && asks(
    'api', 'graphql', '--paginate', '--slurp', '-f', query, '-f', 'owner=lab', '-f', 'repo=repo',
    '-f', `oid=${head}`, '--hostname', 'github.com',
  )) {
    const unit = {
      __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS',
      checkSuite: { app: { databaseId: 15368 } },
    };
    const contexts = { nodes: [unit], totalCount: 1, pageInfo: { hasNextPage: false } };
    return answer([{ data: { repository: { object: { oid: head, statusCheckRollup: { contexts } } } } }]);
  }
  return REFUSED;
}

export function standaloneGithubExecutor(github: StandaloneGithub): WorkExecutor {
  return markImmediateWorkExecutor((command, args, options) => {
    if (command !== 'gh') return inProcessCliWorkExecutor(command, args, options);
    github.calls.push(Object.freeze([...args]));
    const reply = ghReply(github, args, options);
    return immediateWorkExecResult({
      exitCode: reply.exitCode,
      signal: null,
      timedOut: false,
      stdout: Buffer.from(reply.stdout),
      stderr: Buffer.from(reply.stderr),
      durationMs: 0,
    });
  });
}

export async function standaloneFixture(t: TestContext) {
  const fx = makeFixture(t, { 'app.js': "export const admission = 'initial';\n" });
  const env = envWithoutGh(fx.env, fx.root);
  const github: StandaloneGithub = { calls: [] };
  const workExecutor = standaloneGithubExecutor(github);

  const run = (...args: string[]) => fx.run(args, { env, workExecutor });
  const succeed = async (...args: string[]) => {
    const result = await run(...args);
    assert.equal(result.code, 0, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
    return result;
  };

  await succeed('task', 'add', 'Admit verified work', '--change', '--owner', 'builder');
  await succeed(
    'task', 'reproduce', 'task-1', '--accept-passing-base', '--', process.execPath, '--test-reporter=tap',
    '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import test from 'node:test';
      test('app.js exports a legal admission value', async () => {
        const { admission } = await import('./app.js');
        assert.ok(['initial', 'rejected-a', 'rejected-b', 'corrected-c'].includes(admission), String(admission));
      });
    `,
  );
  const workPath = defaultWorkStorePath(fx.stateDir());
  const ledgerPath = defaultVerdictLedgerPath({ evidenceDir: fx.stateDir() });
  const item = (): StoredItem => {
    const store = JSON.parse(readFileSync(workPath, 'utf8')) as { readonly items: readonly StoredItem[] };
    const stored = store.items[0];
    assert.ok(stored);
    return stored;
  };
  const worktree = item().binding.worktreeRoot;
  const branch = fx.git(worktree, 'symbolic-ref', '--short', 'HEAD');
  github.branch = branch;

  const commit = (value: string) => {
    writeFileSync(join(worktree, 'app.js'), `export const admission = '${value}';\n`);
    fx.git(worktree, 'add', 'app.js');
    fx.git(worktree, 'commit', '-m', `set admission ${value}`);
    return { headSha: fx.git(worktree, 'rev-parse', 'HEAD'), treeSha: fx.git(worktree, 'rev-parse', 'HEAD^{tree}') };
  };
  const review = (prRef: string, decision: 'pass' | 'fail') => fx.run([
    'pr', 'record-review', '--pr', prRef, '--owner', 'builder', '--verifier', 'reviewer',
    '--decision', decision, '--summary', `admission ${decision}`, '--evidence', 'exercised the reviewed head',
  ], { cwd: worktree, env, workExecutor });
  const approveTask = async () => {
    await succeed('task', 'run-checks', 'task-1');
    await succeed('task', 'record-review', 'task-1', '--pass', '--by', 'reviewer', '--evidence', 'exercised admission');
    assert.equal(item().stage, 'review-passed');
  };
  const link = (pr: number) => { github.pr = pr; };
  const persistLink = (pr: number) => {
    const store = JSON.parse(readFileSync(workPath, 'utf8')) as { readonly items: readonly StoredItem[] };
    writeFileSync(workPath, JSON.stringify({ ...store, items: store.items.map((entry) => ({ ...entry, pr })) }));
  };

  let seen = 0;
  const newGhCalls = () => {
    const calls = github.calls.slice(seen);
    seen += calls.length;
    return calls;
  };
  const branchRead = ['pr', 'view', branch, '--json', 'number,state,headRefOid,mergedAt,mergeCommit,statusCheckRollup'];
  const assertMergeReads = (pr: string, headSha: string) => {
    const calls = newGhCalls();
    const query = calls.at(-1)?.[5] ?? '';
    assert.match(query, /^query=query\(/);
    const host = ['--hostname', 'github.com'];
    assert.deepEqual(calls, [
      branchRead,
      ['repo', 'view', '--json', 'defaultBranchRef,nameWithOwner,url'],
      ['pr', 'view', pr, '--json', 'state,mergedAt,baseRefName,headRefOid,baseRefOid'],
      ['api', 'repos/lab/repo/branches/main', ...host],
      ['api', 'repos/lab/repo/rules/branches/main?per_page=100', '--paginate', '--slurp', ...host],
      ['api', 'graphql', '--paginate', '--slurp', '-f', query, '-f', 'owner=lab', '-f', 'repo=repo',
        '-f', `oid=${headSha}`, ...host],
    ]);
  };

  return { run, succeed, item, commit, review, approveTask, link, persistLink, newGhCalls, branchRead, assertMergeReads, workPath, ledgerPath };
}
