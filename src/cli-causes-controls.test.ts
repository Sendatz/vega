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
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-causes-ctrl-')));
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

const cleanResults = (cause: { replay: { results: { text: string; verdict: string }[] } }) =>
  cause.replay.results.filter(({ verdict }) => verdict === 'clean' || verdict === 'false-positive')
    .map(({ text, verdict }) => [text, verdict]);

function commitKnownViolations(commit: ReturnType<typeof setup>['commit']): void {
  commit('fix: one\n\nInvariant: invoice.scale', 'db/migrations/001.sql');
  commit('fix: two\n\nInvariant: invoice.scale', 'db/migrations/002.sql');
  commit('fix: three\n\nInvariant: refund.scale', 'db/migrations/003.sql');
  commit('fix: four\n\nInvariant: refund.scale', 'db/migrations/004.sql');
  commit('fix: lone invariant\n\nInvariant: lone.case', 'db/migrations/005.sql');
  commit('fix: unstructured', 'db/migrations/006.sql');
}

test('an occurrence the detector cannot replay is uncovered and blocks a caught verdict', async (t) => {
  const { commit, run, trail } = setup(t);
  commit('docs: correct usage', 'db/README.md');
  const sql = commit('fix: sql scale\n\nInvariant: invoice.scale\nRepro: case-sql', 'db/migrations/001.sql', 'app/one.ts');
  const api = commit('fix: api scale\n\nInvariant: invoice.scale\nRepro: case-api', 'api/scale.ts');
  trail({ jobId: 'api', status: 'failed', invariant: 'invoice.scale', repro: 'case-api', files: ['api/scale.ts'] });
  const [cause] = (await run()).causes;
  assert.equal(cause?.replay.verdict, 'inconclusive');
  assert.deepEqual(cause?.coverage, { totalOccurrences: 2, representedOccurrences: 1, uncoveredRefs: [`git-fix:${api}`] });
  assert.ok(cause?.sourceRefs.includes(`git-fix:${sql}`));
  assert.deepEqual(cause?.replay.results.filter(({ verdict }) => verdict === 'caught').map(({ text }) => text), ['db/migrations/001.sql']);
});

test('refs merged into one occurrence are covered once by any guarded file among them', async (t) => {
  const { commit, run } = setup(t);
  commit('docs: correct usage', 'db/README.md');
  commit('fix: api half\n\nInvariant: one.case\nRepro: case-one', 'api/scale.ts');
  commit('fix: sql half\n\nInvariant: one.case\nRepro: case-one', 'db/migrations/001.sql');
  commit('fix: again\n\nInvariant: one.case', 'db/migrations/002.sql', 'app/two.ts');
  const [cause] = (await run()).causes;
  assert.equal(cause?.replay.verdict, 'caught');
  assert.deepEqual(cause?.coverage, { totalOccurrences: 2, representedOccurrences: 2, uncoveredRefs: [] });
});

test('a clean file that no correction touched still demonstrates a false positive', async (t) => {
  const { commit, run } = setup(t);
  commit('feat: approved migration', 'db/migrations/000.sql');
  commitKnownViolations(commit);
  const { causes } = await run();
  assert.deepEqual(causes.map((cause) => [cause.id, cause.replay.verdict, cleanResults(cause)]), [
    ['invoice.scale', 'false-positive', [['db/migrations/000.sql', 'false-positive']]],
    ['refund.scale', 'false-positive', [['db/migrations/000.sql', 'false-positive']]],
  ]);
});
