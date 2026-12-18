import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { tryCommitAllLooseSync } from './core/git.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function setup(t: test.TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-causes-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  mkdirSync(repo);
  mkdirSync(home);
  initCommittedGitRepo(repo, {}, 'Initial commit');
  const env: NodeJS.ProcessEnv = {
    ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
  };
  const commit = (message: string, ...files: string[]) => {
    for (const file of files) {
      mkdirSync(dirname(join(repo, file)), { recursive: true });
      writeFileSync(join(repo, file), `${message}\n${file}\n`);
    }
    const fast = tryCommitAllLooseSync(repo, { message });
    if (fast !== undefined) return fast;
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', message);
    return git(repo, 'rev-parse', 'HEAD');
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

test('mechanical detection is replayed: nearby allowed file in the guarded directory is a false positive', async (t) => {
  const { commit, run } = setup(t);
  commit('docs: migration notes', 'db/migrations/README.md');
  commit('fix: migration one', 'db/migrations/001.sql');
  commit('fix: migration two', 'db/migrations/002.sql');
  const { causes, mistakeClasses } = await run();
  assert.deepEqual(mistakeClasses.map(({ id, confidence }) => [id, confidence]), [['evolve/protect/db/migrations', 'medium']]);
  assert.deepEqual(causes.map(({ id, basis, replay }) => [id, basis, replay.verdict, replay.basis]),
    [['evolve/protect/db/migrations', 'mechanical', 'false-positive', 'tracked-neighbor-heuristic']]);
});

test('mechanical detection is replayed: a neighbor outside the guarded directory is caught', async (t) => {
  const { commit, run } = setup(t);
  commit('feat: seed data', 'db/seeds/seed.sql');
  commit('fix: migration one', 'db/migrations/001.sql');
  commit('fix: migration two', 'db/migrations/002.sql');
  const { causes } = await run();
  assert.deepEqual(causes.map(({ id, replay }) => [id, replay.verdict]), [['evolve/protect/db/migrations', 'caught']]);
});

test('absolute and escaping trail paths are normalized or skipped and the report completes', async (t) => {
  const { commit, run, trail, repo } = setup(t);
  commit('feat: add source', 'lib/a.ts');
  trail(
    { jobId: 'a', status: 'failed', invariant: 'abs.case', files: ['/outside/x.ts', join(repo, 'lib/a.ts'), '../escape.ts', './lib//b.ts', '.'] },
    { jobId: 'b', status: 'failed', invariant: 'abs.case', files: ['/etc/hosts'] },
  );
  const [cause] = (await run()).causes;
  assert.deepEqual(cause?.occurrences.map(({ files }) => files), [['lib/a.ts', 'lib/b.ts'], []]);
});

test('only the terminal trailer block declares an invariant, not examples in prose', async (t) => {
  const { commit, run } = setup(t);
  const body = 'The documentation includes this example.\nInvariant: docs.example\n\nThis example is for illustration.';
  commit(`docs: describe usage\n\n${body}`, 'docs/one.md');
  commit(`docs: explain notation\n\n${body}`, 'docs/two.md');
  commit('docs: show a closing example\n\nExample follows.\nInvariant: docs.closing', 'docs/three.md');
  commit('docs: show it again\n\nExample follows.\nInvariant: docs.closing', 'docs/four.md');
  commit('fix: first\n\nExplanation.\n\nInvariant: real.case\nSigned-off-by: Fixture <fixture@example.test>', 'a/one.ts');
  commit('fix: second\n\nInvariant: real.case', 'b/two.ts');
  assert.deepEqual((await run()).causes.map(({ id, count }) => [id, count]), [['real.case', 2]]);
});

test('each mechanical cause replays only its own rule over multi-file fixes', async (t) => {
  const { commit, run } = setup(t);
  commit('fix: remove explicit any from first update', '.env.test', 'db/migrations/001.sql');
  commit('fix: remove explicit any from second update', '.env.test', 'db/migrations/002.sql');
  const causes = new Map((await run()).causes.map((cause) => [cause.id, cause]));
  const paths = (id: string) => causes.get(id)?.replay.results.map(({ text, verdict }) => [text, verdict]);
  assert.deepEqual(paths('evolve/protect/.env.test'), [['.env.test', 'caught']]);
  assert.deepEqual(paths('evolve/protect/db/migrations'),
    [['db/migrations/001.sql', 'caught'], ['db/migrations/002.sql', 'caught']]);
  assert.equal(causes.get('evolve/protect/.env.test')?.recommendedLevel, 'guard');
  assert.equal(causes.get('evolve/strict-type-policy')?.replay.verdict, 'inconclusive');
  assert.equal(causes.get('evolve/strict-type-policy')?.recommendedLevel, 'lint-or-check');
});

test('a co-committed passing test and ordinary file are not violating examples', async (t) => {
  const { commit, run } = setup(t);
  commit('docs: how to test', 'tests/README.md');
  commit('fix: migration one', 'db/migrations/001.sql', 'tests/migration1.test.mjs', 'app/one.ts');
  commit('fix: migration two', 'db/migrations/002.sql', 'tests/migration2.test.mjs', 'app/two.ts');
  const [cause] = (await run()).causes.filter(({ id }) => id === 'evolve/protect/db/migrations');
  assert.equal(cause?.replay.verdict, 'caught');
  assert.deepEqual(cause?.replay.results.map(({ text, verdict }) => [text, verdict]),
    [['db/migrations/001.sql', 'caught'], ['db/migrations/002.sql', 'caught'], ['tests/README.md', 'clean']]);
});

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

test('a known violation of the same detector is never a correct control', async (t) => {
  const { commit, run } = setup(t);
  commit('feat: seed data', 'db/seeds/ok.sql');
  commitKnownViolations(commit);
  const { causes } = await run();
  assert.deepEqual(causes.map((cause) => [cause.id, cause.replay.verdict, cleanResults(cause)]), [
    ['invoice.scale', 'caught', [['db/seeds/ok.sql', 'clean']]],
    ['refund.scale', 'caught', [['db/seeds/ok.sql', 'clean']]],
  ]);
});

test('a cause with no tracked file outside the known violations is inconclusive', async (t) => {
  const { commit, run } = setup(t);
  commitKnownViolations(commit);
  const { causes } = await run();
  assert.deepEqual(causes.map((cause) => [cause.id, cause.replay.verdict, cleanResults(cause)]),
    [['invoice.scale', 'inconclusive', []], ['refund.scale', 'inconclusive', []]]);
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

test('a path co-touched by another detector family stays a candidate control', async (t) => {
  const { commit, run, trail, repo } = setup(t);
  commit('docs: index', 'docs/index.md');
  commit('fix: one\n\nInvariant: review.schema', 'db/migrations/a.sql');
  commit('fix: two\n\nInvariant: review.schema', 'db/migrations/b.sql');
  renameSync(join(repo, 'db/migrations'), join(repo, 'schema'));
  symlinkSync('../schema', join(repo, 'db/migrations'));
  commit('refactor: relocate migrations');
  const replayed = async () => (await run()).causes.map((cause) => [cause.id, cause.replay.verdict, cleanResults(cause)]);
  const expected = [['review.schema', 'false-positive', [['db/migrations', 'false-positive']]]];
  assert.deepEqual(await replayed(), expected);
  trail({ jobId: 'once', status: 'failed', invariant: 'unrelated.config', files: ['.env.test', 'db/migrations'] });
  assert.deepEqual(await replayed(), expected);
});

test('paths co-touched by any record of a mechanical occurrence are never its controls', async (t) => {
  const { commit, run, trail } = setup(t);
  commit('feat: add tables', 'db/README.md', 'db/migrations/a.sql', 'db/migrations/b.sql');
  const record = (runId: string, status: string, ...files: string[]) => ({ runId, jobId: 'build', status, files });
  const wide = record('one', 'gate-fail', 'db/migrations/a.sql', 'db/README.md');
  const narrow = record('one', 'failed', 'db/migrations/a.sql');
  const other = record('two', 'failed', 'db/migrations/b.sql');
  const replayed = async (...entries: object[]) => {
    trail(...entries);
    const cause = (await run()).causes.find(({ id }) => id === 'evolve/protect/db/migrations');
    return cause && [cause.count, cause.replay.verdict, cleanResults(cause)];
  };
  const orders = [[wide, narrow, other], [narrow, wide, other]];
  for (const order of orders) assert.deepEqual(await replayed(...order), [2, 'inconclusive', []]);
  const unrelated = record('one', 'rejected', '.env.test', 'db/README.md');
  assert.deepEqual(await replayed(narrow, unrelated, other), [2, 'caught', [['db/README.md', 'clean']]]);
  commit('docs: clean control', 'db/guide.md');
  for (const order of orders) assert.deepEqual(await replayed(...order), [2, 'caught', [['db/guide.md', 'clean']]]);
});
