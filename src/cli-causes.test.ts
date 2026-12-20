import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { tryCommitAllLooseSync } from './core/git.js';
import { withAmbientEnv } from './core/signing-env.js';

const baseGitEnv: NodeJS.ProcessEnv = {
  PATH: `${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};

function setup(t: test.TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-causes-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  mkdirSync(repo);
  mkdirSync(home);
  initCommittedGitRepo(repo, {}, 'Initial commit');
  const env: NodeJS.ProcessEnv = {
    ...baseGitEnv,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
  };
  const commit = (message: string, ...files: string[]) => {
    for (const file of files) {
      mkdirSync(dirname(join(repo, file)), { recursive: true });
      writeFileSync(join(repo, file), `${message}\n${file}\n`);
    }
    const fast = withAmbientEnv(env, () =>
      tryCommitAllLooseSync(repo, {
        message,
        authorName: 'Fixture',
        authorEmail: 'fixture@example.test',
      }));
    assert.ok(fast !== undefined);
    return fast;
  };
  const run = async (...args: string[]) => {
    const result = await runCliInProcess(['pack', 'find-recurring-issues', '--json', '--cwd', repo, '--home', home, ...args],
      { cwd: repo, env, timeoutMs: 60_000 });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout) as {
      causes: { id: string; basis: string; confidence: string; count: number; features: string[]; repros: string[]; sourceRefs: string[];
        occurrences: { files: string[] }[];
        recommendedLevel: string; replay: { verdict: string; basis: string; results: { text: string; verdict: string }[] };
        coverage: { totalOccurrences: number; representedOccurrences: number; uncoveredRefs: string[] } }[];
      mistakeClasses: { id: string; confidence: string }[];
    };
  };
  const trail = (...entries: object[]) => {
    const key = createHash('sha256').update(repo).digest('hex').slice(0, 12);
    const directory = join(root, 'cache', 'worktrees', 'generic', key, 'outcomes');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'trail.jsonl'), entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
  };
  return { commit, run, trail, repo };
}

test('groups structured corrections by invariant across directories and splits one folder', async (t) => {
  const { commit, run } = setup(t);
  const a1 = commit('fix: round totals\n\nInvariant: money.rounding\nFeature: billing\nRepro: test/total.test.ts', 'billing/total.ts');
  const a2 = commit('fix: round refunds\n\nInvariant: money.rounding\nRepro: test/refund.test.ts', 'refunds/amount.ts');
  commit('fix: tax lookup\n\nInvariant: tax.region', 'shared/tax.ts');
  commit('fix: tax region\n\nInvariant: tax.region', 'shared/region.ts');
  commit('fix: stray one-off\n\nInvariant: lone.case', 'shared/lone.ts');
  commit('feat: add shared helper', 'shared/helper.ts');
  const { causes, mistakeClasses } = await run();
  assert.deepEqual(causes.map(({ id, count, basis, confidence }) => [id, count, basis, confidence]), [
    ['money.rounding', 2, 'invariant', 'high'],
    ['tax.region', 2, 'invariant', 'high'],
  ]);
  const rounding = causes[0];
  assert.deepEqual(rounding?.features, ['billing']);
  assert.deepEqual(rounding?.repros, ['test/refund.test.ts', 'test/total.test.ts']);
  assert.deepEqual(rounding?.sourceRefs, [`git-fix:${a1}`, `git-fix:${a2}`].sort());
  assert.deepEqual(mistakeClasses, []);
});

test('deduplicates equivalent occurrences sharing an invariant and repro', async (t) => {
  const { commit, run } = setup(t);
  const first = commit('fix: one\n\nInvariant: dup.case\nRepro: test/x.test.ts', 'a/one.ts');
  const second = commit('fix: two\n\nInvariant: dup.case\nRepro: test/x.test.ts', 'b/two.ts');
  assert.deepEqual((await run()).causes, []);
  const [cause] = (await run('--min-occurrences', '1')).causes;
  assert.equal(cause?.count, 1);
  assert.deepEqual(cause?.sourceRefs, [`git-fix:${first}`, `git-fix:${second}`].sort());
});

test('unstructured directory corrections are low confidence fallbacks', async (t) => {
  const { commit, run } = setup(t);
  commit('fix: one', 'lib/one.ts');
  commit('fix: two', 'lib/two.ts');
  const { causes, mistakeClasses } = await run();
  assert.deepEqual(causes.map(({ id, basis, confidence, replay }) => [id, basis, confidence, replay.verdict]),
    [['evolve/regression/lib', 'directory-fallback', 'low', 'inconclusive']]);
  assert.deepEqual(mistakeClasses.map(({ id, confidence }) => [id, confidence]), [['evolve/regression/lib', 'low']]);
});
