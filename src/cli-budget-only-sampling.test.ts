import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { landingEnvironment } from './cli-landing.test.fixture.js';
import { answer, recordedGh, requiredCiReply } from './cli-required-ci-reader.test.fixture.js';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { tryCommitAllLooseSync, tryResolveLooseHeadSync } from './core/git.js';
import { envWithoutGh } from './work-cli.test.fixture.js';

const testBudget = { version: 1, modes: { unit: { adapter: 'generic', unit: { sourceBytes: 65_536 }, suite: { units: 64 } } } };
const queueQuery = 'query=query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name)'
  + '{pullRequest(number:$number){state baseRefName headRefOid mergeQueueEntry{state headCommit{oid}}}}}';

test('a budget-only candidate sampled for review is refused until it is issued at 0 percent', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-budget-only-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [repo, home] = [join(root, 'repo'), join(root, 'home')];
  mkdirSync(home);
  initCommittedGitRepo(repo, { '.svega.json': JSON.stringify({ testBudget }), 'app.js': 'export const app = 1;\n' }, 'init');
  const trunk = tryResolveLooseHeadSync(repo);
  writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/topic\n');
  writeFileSync(join(repo, '.git', 'refs', 'heads', 'topic'), `${trunk}\n`);
  writeFileSync(join(repo, 'app.test.js'), "require('node:test')('app', () => {});\n");
  const head = tryCommitAllLooseSync(repo, { message: 'cover app' });
  assert.ok(head !== undefined && trunk !== undefined);
  const submission = ['pr', 'merge', '42', '--squash', '--auto', '--match-head-commit', head];
  const confirmation = ['pr', 'view', '42', '--json', 'state,mergedAt,baseRefName,headRefOid,mergeCommit,autoMergeRequest'];
  const queueRead = ['api', 'graphql', '-f', queueQuery, '-f', 'owner=org', '-f', 'name=repo', '-F', 'number=42',
    '--hostname', 'github.com'];
  const open = { state: 'OPEN', baseRefName: 'main', headRefOid: head };
  let submitted = false;
  const rejected: (readonly string[])[] = [];
  const gh = recordedGh((args) => {
    if (isDeepStrictEqual(args, submission)) {
      submitted = true;
      return answer({});
    }
    if (submitted && isDeepStrictEqual(args, confirmation)) return answer(open);
    if (submitted && isDeepStrictEqual(args, queueRead)) {
      const mergeQueueEntry = { state: 'QUEUED', headCommit: { oid: head } };
      return answer({ data: { repository: { pullRequest: { ...open, mergeQueueEntry } } } });
    }
    const reply = requiredCiReply(args, { trunk, head, unreadable: {} });
    if (reply.exitCode !== 0) rejected.push([...args]);
    return reply;
  });
  const submissions = () => gh.readCalls().filter(args => args[0] === 'pr' && args[1] === 'merge');
  const offline = envWithoutGh({
    HOME: home, TMPDIR: root, XDG_CONFIG_HOME: join(home, '.config'), SVEGA_CACHE_DIR: join(root, 'cache'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
  }, root);
  const run = async (percent: string, ...args: string[]) => {
    const env = {
      ...offline, ...landingEnvironment(), SVEGA_UNATTENDED_FEATURES: undefined, SVEGA_AUDIT_PERCENT: percent,
      SVEGA_PR_HEAD_SHA: head, SVEGA_MERGE_GROUP_SHA: head, SVEGA_MERGE_GROUP_BASE_SHA: trunk,
    };
    const { code, stdout } = await runCliInProcess(['--cwd', repo, '--home', home, ...args, '--json'],
      { cwd: repo, env, workExecutor: gh.workExecutor });
    const report = JSON.parse(stdout) as {
      valid?: boolean; eligible?: boolean; reasons?: string[];
      impact?: { action: string }; next?: string; result?: { status: string };
    };
    return { code, report };
  };
  assert.equal((await run('0', 'trust', 'approve')).code, 0);
  assert.equal((await run('0', 'pr', 'record-review', '--pr', '42', '--owner', 'builder', '--verifier', 'reviewer', '--decision', 'pass',
    '--summary', 'Synthetic review', '--evidence', 'Synthetic evidence', '--base', trunk, '--head', head)).code, 0);
  for (const [percent, reasons] of [['100', ['sampled-for-review']], ['0', []]] as const) {
    assert.equal((await run(percent, 'pr', 'verify-features', '--pr', '42', '--by', 'reviewer')).code, 0);
    if (percent !== '0') {
      const { report } = await run(percent, 'pr', 'check-features', '--pr', '42', '--mode', 'shadow');
      const { valid, eligible } = report;
      assert.deepEqual({ valid, eligible, reasons: report.reasons }, { valid: true, eligible: false, reasons });
    }
    for (const alias of percent === '0' ? [['pr', 'merge']] : [['pr', 'merge'], ['land', 'merge', '--mode', 'full']]) {
      const { code, report } = await run(percent, ...alias, '--pr', '42', '--merge-queue');
      assert.equal(code, reasons.length, alias.join(' '));
      assert.equal(report.result?.status, percent === '0' ? 'queued' : 'blocked', alias.join(' '));
      assert.equal(report.impact?.action, percent === '0' ? 'merge' : 'blocked-no-verdict', alias.join(' '));
      if (percent === '0') assert.equal(report.next, undefined, alias.join(' '));
      else {
        assert.match(report.next ?? '', /\S/u, alias.join(' '));
        assert.doesNotMatch(report.next ?? '', /svega (task|work|pr|land) (merge|land)\b/u, alias.join(' '));
      }
      const observed = percent === '0' ? submissions() : gh.readCalls();
      assert.deepEqual(observed, percent === '0' ? [submission] : [], alias.join(' '));
    }
  }
  assert.deepEqual(submissions(), [submission]);
  assert.deepEqual(rejected, []);
});
