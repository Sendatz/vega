import assert from 'node:assert/strict';

import { execFileSync } from 'node:child_process';

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';

import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';

import { tmpdir } from 'node:os';

import { join } from 'node:path';

import type { TestContext } from 'node:test';

import type { AgentRoutingConfig } from '../core/agent-router.js';

import { copyTemplateDirSync } from '../core/cache.js';

import { tryCommitAllLooseSync } from '../core/git.js';

import type { RatchetedCheckResult } from '../types.js';

const savedLoopGitEnv: Record<string, string | undefined> = {};

export function enterAutonomousLoopGitEnv(): void {

  for (const key of ['GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_ATTR_NOSYSTEM']) {

    savedLoopGitEnv[key] = process.env[key];

  }

  process.env.GIT_CONFIG_NOSYSTEM = '1';

  process.env.GIT_CONFIG_GLOBAL = '/dev/null';

  process.env.GIT_ATTR_NOSYSTEM = '1';

}

export function leaveAutonomousLoopGitEnv(): void {

  for (const [k, v] of Object.entries(savedLoopGitEnv)) {

    if (v === undefined) delete process.env[k];

    else process.env[k] = v;

  }

}

export const routing: AgentRoutingConfig = {
  version: 1,
  targets: [{ id: 'builder', harness: 'codex' }, { id: 'reviewer', harness: 'claude' }],
  strategy: { kind: 'by-role', roles: { implement: 'builder', review: 'reviewer' }, fallback: 'builder' },
};

let cachedLoopRepoTemplate: string | undefined;

export function ensureLoopRepoTemplate(): string {

  if (cachedLoopRepoTemplate === undefined) {

    const tplRoot = realpathSync(mkdtempSync(join(tmpdir(), 'svega-loop-tpl-')));

    process.once('exit', () => {

      try { rmSync(tplRoot, { recursive: true, force: true }); } catch {}

    });

    const tplRepo = join(tplRoot, 'repo');

    mkdirSync(tplRepo);

    if (['darwin', 'linux', 'win32'].includes(process.platform)) {

      const dotGit = join(tplRepo, '.git');

      for (const sub of ['objects/pack', 'refs/heads', 'refs/tags']) {

        mkdirSync(join(dotGit, sub), { recursive: true });

      }

      writeFileSync(join(dotGit, 'HEAD'), 'ref: refs/heads/main\n');

      const darwinLines = process.platform === 'darwin' ? '\tignorecase = true\n\tprecomposeunicode = true\n' : process.platform === 'win32' ? '\tignorecase = true\n' : '';

      writeFileSync(

        join(dotGit, 'config'),

        `[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n${darwinLines}[user]\n\tname = Loop Test\n\temail = loop@example.test\n`,

      );

      writeFileSync(join(tplRepo, 'tracked.txt'), 'base\n');

      const sha = tryCommitAllLooseSync(tplRepo, { message: 'Base' });

      if (sha !== undefined) {

        cachedLoopRepoTemplate = tplRepo;

        return cachedLoopRepoTemplate;

      }

      rmSync(dotGit, { recursive: true, force: true });

    }

    const gitEnv: NodeJS.ProcessEnv = {

      PATH: process.env.PATH,

      GIT_CONFIG_NOSYSTEM: '1',

      GIT_CONFIG_GLOBAL: '/dev/null',

      GIT_ATTR_NOSYSTEM: '1',

    };

    execFileSync('git', ['init', '--template=', '-qb', 'main'], { cwd: tplRepo, env: gitEnv });

    execFileSync('git', ['config', 'user.name', 'Loop Test'], { cwd: tplRepo, env: gitEnv });

    execFileSync('git', ['config', 'user.email', 'loop@example.test'], { cwd: tplRepo, env: gitEnv });

    writeFileSync(join(tplRepo, 'tracked.txt'), 'base\n');

    execFileSync('git', ['add', '.'], { cwd: tplRepo, env: gitEnv });

    execFileSync('git', ['commit', '-qm', 'Base'], { cwd: tplRepo, env: gitEnv });

    cachedLoopRepoTemplate = tplRepo;

  }

  return cachedLoopRepoTemplate;

}

export async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'svega-loop-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const repoRoot = join(directory, 'repo');
  const cacheRoot = join(directory, 'cache');
  copyTemplateDirSync(ensureLoopRepoTemplate(), repoRoot);
  return { repoRoot, cacheRoot };
}

export const missionJobs = [{ id: 'repair/api', role: 'implement', prompt: 'Fix retry behavior' }];

export const successfulExerciseCheck: RatchetedCheckResult = {
  tool: 'node-test', mode: 'diff-files', status: 'pass', durationMs: 1,
  blocking: [], suppressedBaselineCount: 0, command: 'node --test', execution: 'success',
};

export function passingMissionVerification(summary?: string): {
  readonly passed: true;
  readonly summary?: string;
  readonly checks: readonly RatchetedCheckResult[];
} {
  return {
    passed: true,
    ...(summary === undefined ? {} : { summary }),
    checks: [successfulExerciseCheck],
  };
}

export function scheduledExecutor(ids: readonly string[], reject: ReadonlySet<string>, log: string[], active: Set<string>, peak: { value: number }) {
  const jobByWorktree = new Map<string, string>();
  return async ({ command, stdin, cwd }: { command: string; stdin?: string; cwd: string }) => {
    if (command === 'codex') {
      const id = ids.find((candidate) => stdin?.includes(`Change for ${candidate}.`));
      assert.ok(id);
      jobByWorktree.set(cwd, id);
      log.push(`start ${id}`);
      active.add(id);
      peak.value = Math.max(peak.value, active.size);
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      await writeFile(join(cwd, 'tracked.txt'), `${id}\n`);
      return { exitCode: 0, stdout: '', stderr: '' };
    }
    const id = jobByWorktree.get(cwd);
    assert.ok(id);
    active.delete(id);
    log.push(`reviewed ${id}`);
    const verdict = reject.has(id) ? { verdict: 'reject', summary: 'Rejected', blockingReasons: ['no'] } : { verdict: 'approve', summary: 'Approved' };
    return { exitCode: 0, stdout: JSON.stringify(verdict), stderr: '' };
  };
}

export function recordingMissionExecutor(onBuild: (jobId: string) => Promise<void>) {
  const events: string[] = [];
  const executor = async ({ stdin }: { readonly stdin?: string }) => {
    const [, stage, jobId = ''] = /^(Implement|Independently review) job (\S+)/.exec(stdin ?? '') ?? [];
    if (stage === 'Implement') {
      events.push(`build ${jobId}`);
      await onBuild(jobId);
      return { exitCode: 0, stdout: '', stderr: '' };
    }
    events.push(`review ${jobId}`);
    return { exitCode: 0, stdout: JSON.stringify({ verdict: 'approve', summary: jobId }), stderr: '' };
  };
  return { events, executor };
}

export const orderedJobs = ['first', 'second', 'third'].map((id) => ({ id, role: 'implement' }));
