import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, invoke } from './cli-ext.test.fixture.js';

const { packSimpleTarGzSync, runReleaseAudit }: {
  packSimpleTarGzSync: (baseDir: string, entryName: string, tarballPath: string) => void;
  runReleaseAudit: (argv?: readonly string[]) => { readonly status: number; readonly stdout: string; readonly stderr: string };
} = await import(new URL('../scripts/release-audit.mjs', import.meta.url).href);

test('mission prepare --worktree binds to an orchestrator worktree and preserves it on finalize', async (t) => {
  const { cwd, home, root, git } = fixture(t);
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  const options = ['--cwd', cwd, '--home', home, '--json'];
  const external = join(root, 'managed-worktree');
  git('worktree', 'add', '-b', 'feat/managed', external, 'HEAD');
  t.after(() => {
    try { git('worktree', 'remove', '--force', '--', external); } catch {}
    try { git('branch', '-D', '--', 'feat/managed'); } catch {}
  });
  const prepared = await invoke('mission', 'prepare', '--prompt', 'Update readme', '--worktree', external, ...options);
  assert.equal(prepared.code, 0, prepared.stderr);
  const run = JSON.parse(prepared.stdout);
  assert.equal(run.executionMode, 'orchestrator-native');
  assert.equal(run.jobs[0].worktreeOwnership, 'external');
  assert.equal(run.jobs[0].branchName, 'feat/managed');

  const badRun = await invoke('mission', 'run', '--prompt', 'Disallow', '--worktree', external, ...options);
  assert.equal(badRun.code, 1);
  assert.match(badRun.stderr, /--worktree is only supported with job-run prepare/);

  const finalized = await invoke('mission', 'finalize', run.runId, run.jobs[0].jobId,
    '--verdict', 'reject', '--summary', 'Keep external worktree', ...options);
  assert.equal(finalized.code, 0, finalized.stderr);
  assert.match(finalized.stdout, /"branchRetained": true/);
  assert.equal(git('branch', '--list', 'feat/managed').toString().trim(), '+ feat/managed');
});

test('release-audit.mjs rejects a fixture tarball containing a home-directory path', (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'svega-audit-fixture-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const pkgDir = join(scratch, 'package');
  mkdirSync(join(pkgDir, 'dist'), { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: '@sendatz/vega', version: '0.2.0' }));
  const leakedPath = '/' + ['Users', 'alice', 'private', 'repo'].join('/');
  writeFileSync(join(pkgDir, 'dist', 'leaked.js'), `export const path = ${JSON.stringify(leakedPath)};\n`);
  const tarball = join(scratch, 'bad.tgz');
  packSimpleTarGzSync(scratch, 'package', tarball);

  const result = runReleaseAudit([tarball]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /leak\/home-path-macos/);
});
