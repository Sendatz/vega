import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-causes-co-')));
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
