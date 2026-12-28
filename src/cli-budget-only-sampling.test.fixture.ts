import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { automationHoldDir } from './cli-feature-decision.js';
import { landingEnvironment } from './cli-landing.test.fixture.js';
import { answer, recordedGh, requiredCiReply } from './cli-required-ci-reader.test.fixture.js';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { resolveRepoStateDir } from './core/cache.js';
import { tryCommitAllLooseSync, tryResolveLooseHeadSync } from './core/git.js';
import { isLandingPrView } from './core/landing-view.test.fixture.js';
import { envWithoutGh } from './work-cli.test.fixture.js';

const testBudget = { version: 1, modes: { unit: { adapter: 'generic', unit: { sourceBytes: 65_536 }, suite: { units: 64 } } } };

export async function reviewedBudgetOnlyRepo(t: TestContext) {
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
  const gh = recordedGh((args) => {
    if (args[0] === 'pr' && args[1] === 'merge') return answer({});
    if (isLandingPrView(args, 42, ['after'])) {
      return answer({
        state: 'MERGED', mergedAt: '2026-01-01T00:00:00Z', baseRefName: 'main', headRefOid: head, mergeCommit: { oid: '9'.repeat(40) },
      });
    }
    return requiredCiReply(args, { head, trunk, unreadable: {} });
  });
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
  const refuse = async (percent: string, alias: readonly string[]) => {
    const label = `${percent}: ${alias.join(' ')}`;
    const { code, report } = await run(percent, ...alias, '--pr', '42');
    assert.equal(code, 1, label);
    assert.equal(report.result?.status, 'blocked', label);
    assert.equal(report.impact?.action, 'blocked-no-verdict', label);
    assert.match(report.next ?? '', /\S/u, label);
    assert.doesNotMatch(report.next ?? '', /svega (task|work|pr|land) (merge|land)\b/u, label);
  };
  assert.equal((await run('0', 'trust', 'approve')).code, 0);
  assert.equal((await run('0', 'pr', 'record-review', '--pr', '42', '--owner', 'builder', '--verifier', 'reviewer', '--decision', 'pass',
    '--summary', 'Synthetic review', '--evidence', 'Synthetic evidence', '--base', trunk, '--head', head)).code, 0);
  const holdDir = automationHoldDir(resolveRepoStateDir(join(repo, '.git'), offline));
  return { trunk, head, gh, holdDir, run, refuse };
}
