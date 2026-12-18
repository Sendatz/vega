import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { resolveRepoStateDir } from './core/cache.js';

const nodeBin = dirname(process.execPath);

function git(root: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

function setup() {
  const base = mkdtempSync(join(tmpdir(), 'svega-watch-holds-'));
  const root = join(base, 'repo');
  const home = join(base, 'home');
  const bin = join(base, 'bin');
  const config = join(base, 'config');
  const cache = join(base, 'cache');
  const xdgCache = join(base, 'xdg-cache');
  const ghLog = join(base, 'gh.log');
  for (const path of [root, home, bin, config, cache, xdgCache]) mkdirSync(path);
  initCommittedGitRepo(root, { 'base.txt': 'base\n' }, 'base');
  writeFileSync(join(root, 'landed.txt'), 'landed\n');
  git(root, 'add', 'landed.txt');
  git(root, 'commit', '-qm', 'landed');
  const landed = git(root, 'rev-parse', 'HEAD');
  writeFileSync(join(bin, 'gh'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(ghLog)}, JSON.stringify(args) + '\\n');
if (args[0] === 'pr') {
  const kind = process.env.SVEGA_PR_KIND;
  const pr = kind === 'open' ? { state: 'OPEN' } : kind === 'unknown' ? { state: 'WHAT' }
    : { state: 'MERGED', mergeCommit: { oid: process.env.SVEGA_MERGE_SHA }, ...(kind === 'missing-branch' ? {} : { baseRefName: 'main' }), changedFiles: 1 };
  process.stdout.write(JSON.stringify(pr));
} else if (args[0] === 'repo') process.stdout.write(JSON.stringify({ nameWithOwner: 'test/repo' }));
else if (args[0] === 'api') { process.stderr.write('synthetic private fixture error'); process.exit(1); }
else process.exit(1);
`, { mode: 0o700 });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: config,
    XDG_CACHE_HOME: xdgCache,
    SVEGA_CACHE_DIR: cache,
    GH_CALL_LOG: ghLog,
    SVEGA_MERGE_SHA: landed,
    PATH: `${nodeBin}:${bin}:${process.env.PATH ?? ''}`,
  };
  const run = (...args: string[]) => runCliInProcess(['--cwd', root, '--home', home, ...args], {
    cwd: root, env, timeoutMs: 60_000,
  });
  const ghCalls = () => readFileSync(ghLog, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[]);
  const cleanup = () => rmSync(base, { recursive: true, force: true });
  return { root, home, cache, env, landed, run, ghCalls, cleanup };
}

test('records post-merge holds only on an explicit feature recheck request', async (t) => {
  const data = setup();
  t.after(data.cleanup);
  const plain = await data.run('pr', 'watch-post-merge', '42', '--json');
  assert.equal(plain.status, 2);
  assert.deepEqual(data.ghCalls().map((args) => args[0]), ['pr', 'repo', 'api']);
  assert.doesNotMatch(plain.stdout, /holds|holdErrors/);

  const noRecord = await data.run('pr', 'watch-post-merge', '42', '--recheck-features', '--json');
  assert.equal(noRecord.status, 2);
  assert.doesNotMatch(noRecord.stdout, /holds|holdErrors/);
  const initiallyEmpty = await data.run('pr', 'list-holds', '--json');
  assert.equal(initiallyEmpty.status, 0);
  assert.deepEqual((JSON.parse(initiallyEmpty.stdout) as { holds: unknown[] }).holds, []);
  const help = await data.run('pr', 'watch-post-merge', '--help');
  assert.equal(help.status, 0);
  assert.equal(data.ghCalls().length, 6);

  const malformed = await data.run('pr', 'watch-post-merge', '42', '--recheck-features', '--record-holds', '--dry-run');
  assert.equal(malformed.status, 1);
  assert.equal(data.ghCalls().length, 6);
  const wrongCommand = await data.run('pr', 'list-holds', '--record-holds');
  assert.equal(wrongCommand.status, 1);
  assert.equal(data.ghCalls().length, 6);

  const recorded = await data.run('pr', 'watch-post-merge', '42', '--recheck-features', '--record-holds', '--json');
  assert.equal(recorded.status, 2, `${recorded.stdout}\n${recorded.stderr}`);
  assert.notEqual(recorded.stdout, '', recorded.stderr);
  const report = JSON.parse(recorded.stdout) as { holds: { id: string }[]; holdErrors: string[]; features: { status: string } };
  assert.equal(data.ghCalls().length, 9);
  assert.equal(report.features.status, 'not-proven');
  assert.equal(report.holds.length, 1);
  assert.deepEqual(report.holdErrors, []);
  const repeated = await data.run('pr', 'watch-post-merge', '42', '--record-holds', '--recheck-features', '--json');
  assert.equal(repeated.status, 2);
  assert.equal(data.ghCalls().length, 12);
  const repeatedReport = JSON.parse(repeated.stdout) as { holds: { id: string }[] };
  assert.equal(repeatedReport.holds[0]?.id, report.holds[0]?.id);
  const listed = await data.run('pr', 'list-holds', '--json');
  assert.equal(listed.status, 0);
  const listReport = JSON.parse(listed.stdout) as { holds: { id: string }[] };
  assert.deepEqual(listReport.holds.map((hold) => hold.id), [report.holds[0]?.id]);
  assert.doesNotMatch(recorded.stdout, /synthetic private fixture error/);
  const human = await data.run('pr', 'watch-post-merge', '42', '--record-holds', '--recheck-features');
  assert.equal(human.status, 2);
  assert.match(human.stdout, new RegExp(report.holds[0]?.id ?? 'missing-hold-id'));
  assert.equal(data.ghCalls().length, 15);
});

test('known unmerged, unknown, and branchless requests have bounded writes and exits', async (t) => {
  const data = setup();
  t.after(data.cleanup);
  data.env.SVEGA_PR_KIND = 'open';
  const open = await data.run('pr', 'watch-post-merge', '42', '--recheck-features', '--record-holds', '--json');
  assert.equal(open.status, 2);
  assert.deepEqual((JSON.parse(open.stdout) as { holds: unknown[] }).holds, []);
  assert.deepEqual(data.ghCalls().map((args) => args[0]), ['pr']);

  data.env.SVEGA_PR_KIND = 'unknown';
  const unknown = await data.run('pr', 'watch-post-merge', '43', '--recheck-features', '--record-holds', '--json');
  assert.equal(unknown.status, 2);
  assert.equal((JSON.parse(unknown.stdout) as { holds: unknown[] }).holds.length, 1);

  data.env.SVEGA_PR_KIND = 'missing-branch';
  const missing = await data.run('pr', 'watch-post-merge', '44', '--recheck-features', '--record-holds', '--json');
  assert.equal(missing.status, 2);
  const report = JSON.parse(missing.stdout) as { holds: unknown[]; holdErrors: string[] };
  assert.equal(report.holds.length, 1);
  assert.deepEqual(report.holdErrors, []);
});

test('reports hold store corruption as unhealthy without exposing provider errors', async (t) => {
  const data = setup();
  t.after(data.cleanup);
  const commonDir = git(data.root, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  const store = join(resolveRepoStateDir(commonDir, data.env), 'automation');
  mkdirSync(join(store, 'holds'), { recursive: true });
  writeFileSync(join(store, 'holds', 'bad-id.json'), '{"private":"corrupt"}\n');
  const outcome = await data.run('pr', 'watch-post-merge', '42', '--recheck-features', '--record-holds', '--json');
  assert.equal(outcome.status, 1);
  const result = JSON.parse(outcome.stdout) as { healthy: boolean; holdErrors: string[]; error?: string };
  assert.equal(result.healthy, false);
  assert.ok(result.holdErrors.length > 0);
  assert.match(result.error ?? '', /could not be recorded|could not be verified/i);
  assert.doesNotMatch(outcome.stdout, /synthetic private fixture error|private.*corrupt/);
});
