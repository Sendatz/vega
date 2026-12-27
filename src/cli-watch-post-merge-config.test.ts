import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, delimiter } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from './core/git-operations.test.fixture.js';

const nodeBin = dirname(process.execPath);

interface Fixture {
  readonly root: string;
  readonly home: string;
  readonly xdgConfig: string;
  readonly xdgCache: string;
  readonly cache: string;
  readonly cleanup: () => void;
}

interface History {
  readonly firstParent: string;
  readonly mergeCommit: string;
  readonly laterMain: string;
}

const cleanGitEnv: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};

function git(root: string, ...args: string[]): string {
  const fast = tryExecGitSyncInProcess(root, args, cleanGitEnv);
  if (fast !== undefined) return fast.trim();
  return execFileSync('git', args, { cwd: root, env: cleanGitEnv, encoding: 'utf8' }).trim();
}

function fixture(): Fixture {
  const base = mkdtempSync(join(tmpdir(), 'svega-watch-config-'));
  const root = join(base, 'repo');
  const home = join(base, 'home');
  const xdgConfig = join(base, 'xdg-config');
  const xdgCache = join(base, 'xdg-cache');
  const cache = join(base, 'svega-cache');
  for (const path of [root, home, xdgConfig, xdgCache, cache]) mkdirSync(path);
  return { root, home, xdgConfig, xdgCache, cache, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

function initializeRepository(root: string): History {
  initCommittedGitRepo(root, { '.svega.json': '{"stack":"node-ts"}\n', 'base.txt': 'base\n' }, 'base');
  const firstParent = git(root, 'rev-parse', 'HEAD');
  writeFileSync(join(root, '.svega.json'), '{"packs":["./missing-at-merge"]}\n');
  writeFileSync(join(root, 'landed.txt'), 'landed\n');
  git(root, 'add', '.svega.json', 'landed.txt');
  git(root, 'commit', '-qm', 'landed configuration');
  const mergeCommit = git(root, 'rev-parse', 'HEAD');
  git(root, 'checkout', '-qb', 'later-main');
  writeFileSync(join(root, '.svega.json'), '{"packs":["./missing-on-current-main"]}\n');
  writeFileSync(join(root, 'later.txt'), 'later main\n');
  git(root, 'add', '.svega.json', 'later.txt');
  git(root, 'commit', '-qm', 'later main configuration');
  return { firstParent, mergeCommit, laterMain: git(root, 'rev-parse', 'HEAD') };
}

function fakeGh(root: string): string {
  const bin = join(root, '..', 'bin');
  mkdirSync(bin);
  const script = join(bin, 'gh');
  writeFileSync(script, `#!/bin/sh\nprintf '%s\\n' "$*" >> "$GH_CALL_LOG"\ncase "$1" in\n  pr) printf '{"state":"MERGED","mergeCommit":{"oid":"%s"},"baseRefName":"main","changedFiles":1}\\n' "$SVEGA_TEST_MERGE_COMMIT" ;;\n  repo) printf '%s\\n' '{"nameWithOwner":"test/repo"}' ;;\n  api) printf '%s\\n' 'unavailable' >&2; exit 1 ;;\n  *) exit 1 ;;\nesac\n`);
  chmodSync(script, 0o700);
  return bin;
}

function run(data: Fixture, bin: string, mergeCommit: string) {
  const log = join(data.root, '..', 'gh.calls');
  return runCliInProcess(['pr', 'watch-post-merge', '42', '--recheck-features', '--json'], {
    cwd: data.root,
    env: {
      ...process.env,
      HOME: data.home,
      XDG_CONFIG_HOME: data.xdgConfig,
      XDG_CACHE_HOME: data.xdgCache,
      SVEGA_CACHE_DIR: data.cache,
      GH_CALL_LOG: log,
      SVEGA_TEST_MERGE_COMMIT: mergeCommit,
      PATH: `${nodeBin}${delimiter}${bin}${delimiter}${process.env.PATH ?? ''}`,
    },
  });
}

function snapshotTree(root: string): readonly string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name);
    const name = relative(root, path);
    return entry.isDirectory()
      ? [`${name}/`, ...snapshotTree(path).map((child) => `${name}/${child}`)]
      : [`${name}:${readFileSync(path, 'utf8')}`];
  }).sort();
}

function snapshotFiles(root: string): readonly string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name);
    const name = relative(root, path);
    return entry.isDirectory()
      ? snapshotFiles(path).map((child) => `${name}/${child}`)
      : [`${name}:${readFileSync(path, 'utf8')}`];
  }).sort();
}

function object(value: unknown): Record<string, unknown> {
  assert.equal(typeof value, 'object');
  assert.ok(value !== null);
  return value as Record<string, unknown>;
}

function resultFeatures(stdout: string): Record<string, unknown> {
  return object(object(JSON.parse(stdout)).features);
}

function writeStaleTrustRecord(data: Fixture): string {
  const trustDir = join(data.xdgConfig, 'svega');
  mkdirSync(trustDir);
  const trustPath = join(trustDir, 'trust.json');
  const repoRoot = realpathSync(data.root);
  writeFileSync(trustPath, JSON.stringify({
    version: 1,
    repos: { [repoRoot]: { repoRoot, configHash: '0'.repeat(64), approvedAt: 'test' } },
    trustedSources: [],
  }));
  return trustPath;
}

test('stops a changed landing configuration before selecting features or writing evidence', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  const history = initializeRepository(data.root);
  const bin = fakeGh(data.root);
  const trustPath = writeStaleTrustRecord(data);
  const trustBefore = readFileSync(trustPath, 'utf8');
  const configBefore = snapshotTree(data.xdgConfig);
  const xdgCacheBefore = snapshotTree(data.xdgCache);
  const cacheBefore = snapshotFiles(data.cache);
  const originalStatus = git(data.root, 'status', '--porcelain');
  assert.equal(history.firstParent, git(data.root, 'rev-parse', `${history.mergeCommit}^1`));
  assert.equal(git(data.root, 'rev-parse', 'HEAD'), history.laterMain);
  assert.notEqual(readFileSync(join(data.root, '.svega.json'), 'utf8'),
    tryExecGitSyncInProcess(data.root, ['show', `${history.mergeCommit}:.svega.json`], cleanGitEnv)
      ?? execFileSync('git', ['show', `${history.mergeCommit}:.svega.json`], { cwd: data.root, env: cleanGitEnv, encoding: 'utf8' }));

  const outcome = await run(data, bin, history.mergeCommit);

  assert.equal(outcome.status, 1, `${outcome.stdout}\n${outcome.stderr}`);
  const result = object(JSON.parse(outcome.stdout));
  const features = object(result.features);
  assert.equal(result.mergeCommitSha, history.mergeCommit);
  assert.equal(features.status, 'not-proven');
  assert.equal(result.healthy, false);
  assert.match(JSON.stringify(result.problems), /configuration changed/i);
  assert.match(JSON.stringify(features.reasons), /configuration changed/i);
  assert.deepEqual(features.selected, []);
  assert.deepEqual(features.regressed, []);
  assert.deepEqual(features.unproven, []);
  assert.equal(JSON.stringify(result).includes('missing-at-merge'), false);
  assert.equal(JSON.stringify(result).includes('missing-on-current-main'), false);
  assert.equal(readFileSync(trustPath, 'utf8'), trustBefore);
  assert.deepEqual(snapshotTree(data.xdgConfig), configBefore);
  assert.deepEqual(snapshotTree(data.xdgCache), xdgCacheBefore);
  assert.deepEqual(snapshotFiles(data.cache), cacheBefore);
  assert.equal(git(data.root, 'status', '--porcelain'), originalStatus);
  assert.equal(git(data.root, 'rev-parse', 'HEAD'), history.laterMain);
});

test('keeps a no-record configuration change distinct from stale approved metadata', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  const history = initializeRepository(data.root);
  const bin = fakeGh(data.root);
  const configBefore = snapshotTree(data.xdgConfig);
  const cacheBefore = snapshotFiles(data.cache);

  const outcome = await run(data, bin, history.mergeCommit);

  assert.equal(outcome.status, 2, `${outcome.stdout}\n${outcome.stderr}`);
  const features = resultFeatures(outcome.stdout);
  assert.equal(features.status, 'not-proven');
  assert.match(JSON.stringify(features.reasons), /configuration must be trusted/i);
  assert.equal(JSON.stringify(features.reasons).includes('changed since it was approved'), false);
  assert.deepEqual(snapshotTree(data.xdgConfig), configBefore);
  assert.deepEqual(snapshotFiles(data.cache), cacheBefore);
  assert.equal(git(data.root, 'rev-parse', 'HEAD'), history.laterMain);
});
