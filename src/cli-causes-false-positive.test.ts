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
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-causes-fp-')));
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
