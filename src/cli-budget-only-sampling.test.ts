import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { installFakeGh } from './cli-landing-install.test.fixture.js';
import { landingEnvironment } from './cli-landing.test.fixture.js';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { tryCommitAllLooseSync, tryResolveLooseHeadSync } from './core/git.js';
import { envWithoutGh } from './work-cli.test.fixture.js';

const testBudget = { version: 1, modes: { unit: { adapter: 'generic', unit: { sourceBytes: 65_536 }, suite: { units: 64 } } } };

test('a budget-only candidate sampled for review is refused until it is issued at 0 percent', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-budget-only-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [repo, home, bin, writes] = [join(root, 'repo'), join(root, 'home'), join(root, 'bin'), join(root, 'writes')];
  mkdirSync(home);
  initCommittedGitRepo(repo, { '.svega.json': JSON.stringify({ testBudget }), 'app.js': 'export const app = 1;\n' }, 'init');
  const trunk = tryResolveLooseHeadSync(repo);
  writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/topic\n');
  writeFileSync(join(repo, '.git', 'refs', 'heads', 'topic'), `${trunk}\n`);
  writeFileSync(join(repo, 'app.test.js'), "require('node:test')('app', () => {});\n");
  const head = tryCommitAllLooseSync(repo, { message: 'cover app' });
  assert.ok(head !== undefined && trunk !== undefined);
  installFakeGh(bin, join(root, 'calls'), head, trunk);
  const offline = envWithoutGh({
    HOME: home, TMPDIR: root, XDG_CONFIG_HOME: join(home, '.config'), SVEGA_CACHE_DIR: join(root, 'cache'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
  }, root);
  const run = async (percent: string, ...args: string[]) => {
    const env = {
      ...offline, ...landingEnvironment(), SVEGA_UNATTENDED_FEATURES: undefined, SVEGA_AUDIT_PERCENT: percent,
      PATH: `${bin}${delimiter}${offline.PATH}`, ADMISSION_LOG: writes, SVEGA_PR_HEAD_SHA: head,
      SVEGA_MERGE_GROUP_SHA: head, SVEGA_MERGE_GROUP_BASE_SHA: trunk,
    };
    const { code, stdout } = await runCliInProcess(['--cwd', repo, '--home', home, ...args, '--json'], { cwd: repo, env });
    return { code, report: JSON.parse(stdout) as { valid?: boolean; reasons?: string[] } };
  };
  assert.equal((await run('0', 'trust', 'approve')).code, 0);
  assert.equal((await run('0', 'pr', 'record-review', '--pr', '42', '--owner', 'builder', '--verifier', 'reviewer', '--decision', 'pass',
    '--summary', 'Synthetic review', '--evidence', 'Synthetic evidence', '--base', trunk, '--head', head)).code, 0);
  for (const [percent, reasons] of [['100', ['sampled-for-review']], ['0', []]] as const) {
    assert.equal((await run(percent, 'pr', 'verify-features', '--pr', '42', '--by', 'reviewer')).code, 0);
    if (percent !== '0') {
      const { report } = await run(percent, 'pr', 'check-features', '--pr', '42', '--mode', 'shadow');
      assert.deepEqual({ valid: report.valid, reasons: report.reasons }, { valid: true, reasons });
    }
    for (const alias of percent === '0' ? [['pr', 'merge']] : [['pr', 'merge'], ['land', 'merge', '--mode', 'full']]) {
      assert.equal((await run(percent, ...alias, '--pr', '42', '--merge-queue')).code, reasons.length, alias.join(' '));
      assert.equal(existsSync(writes), percent === '0', alias.join(' '));
    }
  }
  assert.equal(readFileSync(writes, 'utf8'), `pr merge 42 --squash --auto --match-head-commit ${head}\n`);
});
