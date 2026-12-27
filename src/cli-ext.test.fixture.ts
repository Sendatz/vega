import assert from 'node:assert/strict';

import { execFileSync } from 'node:child_process';

import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync, realpathSync } from 'node:fs';

import { tmpdir } from 'node:os';

import { join } from 'node:path';

import type { TestContext } from 'node:test';

import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';

import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from './core/git-operations.test.fixture.js';

import type { PreparedMissionRun } from './runners/mission.js';

const cleanCliGitEnv: NodeJS.ProcessEnv = {

  PATH: process.env.PATH,

  GIT_CONFIG_NOSYSTEM: '1',

  GIT_CONFIG_GLOBAL: '/dev/null',

  GIT_ATTR_NOSYSTEM: '1',

};

export async function invokeWith(
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly formalTypedExecutor?: NonNullable<Parameters<typeof runCliInProcess>[1]>['formalTypedExecutor'];
    readonly commandExecutor?: NonNullable<Parameters<typeof runCliInProcess>[1]>['commandExecutor'];
  },
  ...args: string[]
) {
  const res = await runCliInProcess(args, {
    env: options.env ?? cleanCliGitEnv,
    ...(options.formalTypedExecutor === undefined ? {} : { formalTypedExecutor: options.formalTypedExecutor }),
    ...(options.commandExecutor === undefined ? {} : { commandExecutor: options.commandExecutor }),
  });
  return { code: res.code, stdout: res.stdout, stderr: res.stderr };
}

export async function invoke(...args: string[]) {
  return invokeWith({}, ...args);
}

export function fixture(t: TestContext) {

  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'svega-cli-')));

  t.after(() => rmSync(root, { recursive: true, force: true }));

  const cwd = join(root, 'repo');

  const home = join(root, 'home');

  mkdirSync(cwd);

  mkdirSync(home);

  const gitEnv = { ...cleanCliGitEnv, HOME: home };

  const git = (...args: string[]) => {

    const fast = tryExecGitSyncInProcess(cwd, args, gitEnv);

    if (fast !== undefined) return Buffer.from(fast, 'utf8');

    if (!existsSync(cwd)) {
      const err = new Error(`ENOENT: no such file or directory, uv_chdir '${cwd}'`) as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    }

    return execFileSync('git', args, { cwd, env: gitEnv, stdio: 'pipe' });

  };

  initCommittedGitRepo(cwd, {}, 'Initial commit');

  return { cwd, home, root, git };

}

export function missionPackFixture(t: TestContext) {
  const { cwd, home, root, git } = fixture(t);
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  const commit = () => {
    git('add', '-A');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false',
      '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Update mission pack');
    return git('rev-parse', 'HEAD').toString().trim();
  };
  const prepare = async (...args: string[]) => {
    const result = await invoke('mission', 'prepare', '--prompt', 'Review the project', '--cwd', cwd, '--home', home, '--json', ...args);
    assert.equal(result.code, 0, result.stderr);
    const { jobs: [job] }: PreparedMissionRun = JSON.parse(result.stdout);
    assert.ok(job);
    return job;
  };
  return { cwd, root, commit, prepare };
}

export function writeMissionPack(directory: string, convention: string) {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'svega-pack.json'), JSON.stringify({
    version: 1, id: 'local-procedures', name: 'Local procedures', scope: 'project',
    conventions: [{ id: 'local-style', path: convention, stage: 'any' }],
  }));
}

export function snapshotTree(dir: string): readonly string[] {
  if (!existsSync(dir)) return [];
  const entries: string[] = [];
  const walk = (current: string, prefix: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(current, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const stat = lstatSync(full);
      entries.push(`${rel}:${stat.isDirectory() ? 'd' : 'f'}:${stat.size}:${Math.trunc(stat.mtimeMs)}`);
      if (entry.isDirectory()) walk(full, rel);
    }
  };
  walk(dir, '');
  return entries;
}

export async function checkSource(t: TestContext, source: string, ...flags: string[]) {
  const { cwd, home } = fixture(t);
  writeFileSync(join(cwd, 'index.ts'), source);
  writeFileSync(join(cwd, 'tsconfig.json'), '{"compilerOptions":{"lib":["es5"],"types":[]}}');
  return invoke('check', '--full', '--cwd', cwd, '--home', home, ...flags);
}
