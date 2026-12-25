import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { inProcessCliWorkExecutor, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { tryResolveLooseHeadSync } from './core/git.js';
import { requiredCiFixture } from './core/required-ci.test.fixture.js';
import type { fixture } from './inverted-pyramid.test.fixture.js';
import { immediateWorkExecResult, markImmediateWorkExecutor, type WorkExecutor } from './runners/work.js';

type Fixture = ReturnType<typeof fixture>;
type Worktree = { readonly cwd: string };
type PrNumber = '41' | '42';

const REPO_VIEW = ['repo', 'view', '--json', 'defaultBranchRef,nameWithOwner,url'];

function prView(pr: PrNumber): string[] {
  return ['pr', 'view', pr, '--json', 'state,mergedAt,baseRefName,headRefOid,baseRefOid'];
}

function githubAnswer(args: readonly string[], pr: PrNumber, head: string, trunk: string): unknown {
  if (isDeepStrictEqual(args, REPO_VIEW)) {
    return { defaultBranchRef: { name: 'main', target: { oid: trunk } }, nameWithOwner: 'example/repo' };
  }
  if (isDeepStrictEqual(args, prView(pr))) {
    return { state: 'OPEN', mergedAt: null, baseRefName: 'main', headRefOid: head, baseRefOid: trunk };
  }
  if (args.some((arg) => arg === '--hostname' || arg.startsWith('--hostname='))) return undefined;
  return requiredCiFixture(args, { repo: 'example/repo', branch: 'main', head, trunk });
}

function githubExecutor(main: Fixture, worktree: Worktree, pr: PrNumber): WorkExecutor {
  return markImmediateWorkExecutor((command, args, options) => {
    if (command !== 'gh') return inProcessCliWorkExecutor(command, args, options);
    const { git } = main.checkout(options.cwd);
    const answer = resolve(options.cwd) === resolve(worktree.cwd)
      ? githubAnswer(args, pr, git('rev-parse', 'HEAD'), git('rev-parse', 'refs/heads/main'))
      : undefined;
    return immediateWorkExecResult({
      exitCode: answer === undefined ? 1 : 0,
      signal: null,
      timedOut: false,
      stdout: Buffer.from(answer === undefined ? '' : `${JSON.stringify(answer)}\n`),
      stderr: Buffer.from(answer === undefined ? `Unexpected gh invocation: ${args.join(' ')}\n` : ''),
      durationMs: 0,
    });
  });
}

export async function previewLanding(main: Fixture, worktree: Worktree, pr: PrNumber): Promise<unknown> {
  const { cwd, git } = main.checkout(worktree.cwd);
  const otherPr = pr === '41' ? '42' : '41';
  const workExecutor = githubExecutor(main, worktree, pr);
  const read = async (args: readonly string[]): Promise<string> => {
    const result = await workExecutor('gh', args, { cwd, env: main.env, timeoutMs: 30_000 });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString('utf8'));
    return result.stdout.toString('utf8');
  };
  const land = (executor: WorkExecutor) =>
    runCliInProcess(['--cwd', cwd, 'land', 'check', '--pr', pr, '--json'], { cwd, env: main.env, workExecutor: executor });

  assert.partialDeepStrictEqual(JSON.parse(await read(prView(pr))), {
    headRefOid: tryResolveLooseHeadSync(cwd) ?? git('rev-parse', 'HEAD'),
    baseRefOid: git('rev-parse', 'refs/heads/main'),
  });
  for (const refused of [
    prView(otherPr),
    [...prView(pr), '--repo', 'wrong/repo'],
    ['api', 'repos/wrong/repo/branches/main'],
    ['api', 'repos/example/repo/branches/main', '--hostname', 'github.com'],
  ]) {
    await assert.rejects(read(refused), /Unexpected gh invocation/);
  }

  const wrongPr = await land(githubExecutor(main, worktree, otherPr));
  assert.equal(wrongPr.status, 1, wrongPr.stderr || wrongPr.stdout);
  assert.partialDeepStrictEqual(JSON.parse(wrongPr.stdout), {
    action: 'hold-required-ci',
    hold: {
      kind: 'ci-unreadable',
      reason: 'Pull request identity could not be read or does not match the evaluated target.',
    },
  });

  const landing = await land(workExecutor);
  assert.equal(landing.status, 0, landing.stderr || landing.stdout);
  return JSON.parse(landing.stdout);
}
