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
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-causes-mech-')));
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
