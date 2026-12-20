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
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-causes-rep-')));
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
