import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { execGit } from './git.js';

export const listArgs = ['worktree', 'list', '--porcelain', '-z'];
export const probeArgs = ['rev-parse', '--path-format=absolute', '--git-common-dir'];
export const skip = process.platform === 'win32';

export interface Failure {
  readonly stderr: string;
  readonly exitCode?: number;
}

export function commondirFailure(directory: string): Failure {
  return { stderr: `fatal: failed to read ${directory}/commondir: Success\n` };
}

export function lockedFailure(directory: string, reason = 'No such file or directory'): Failure {
  return { stderr: `fatal: failed to read '${directory}/locked': ${reason}\n` };
}

export const unrelated: Failure = { stderr: 'fatal: not a git repository\n' };

const noSleep = (): Promise<void> => Promise.resolve();

export function makePureFixture(t: TestContext, failures: readonly Failure[], expectedProbes = 0) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-git-wt-pure-')));
  const repo = join(root, 'repo');
  const peer = join(root, 'peer');
  mkdirSync(join(repo, '.git'), { recursive: true });
  const head = 'a'.repeat(40);
  const listing = `worktree ${repo}\0HEAD ${head}\0branch refs/heads/main\0\0worktree ${peer}\0HEAD ${head}\0detached\0\0`;
  let activeFailures: readonly Failure[] = failures;
  let callIndex = 0;
  const callLog: string[] = [];
  const probeLog: string[] = [];

  const runner = async (_cwd: string, args: readonly string[]): Promise<string> => {
    if (args.length === probeArgs.length && probeArgs.every((arg, index) => args[index] === arg)) {
      probeLog.push(args.join(' '));
      return `${join(repo, '.git')}\n`;
    }
    callLog.push(args.join(' '));
    const current = activeFailures[callIndex];
    callIndex += 1;
    if (current !== undefined) {
      throw Object.assign(new Error(`Command failed: git ${args.join(' ')}`), {
        code: current.exitCode ?? 128,
        stdout: '',
        stderr: current.stderr,
      });
    }
    if (args.length === listArgs.length && listArgs.every((arg, index) => args[index] === arg)) {
      return listing;
    }
    throw Object.assign(new Error(`Command failed: git ${args.join(' ')}`), {
      code: 1,
      stdout: '',
      stderr: 'unexpected git arguments\n',
    });
  };

  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    assert.deepEqual(probeLog, Array.from({ length: expectedProbes }, () => probeArgs.join(' ')));
  });

  const exec = (cwd: string, args: readonly string[]) => execGit(cwd, args, { runner, sleep: noSleep });
  const assertFails = async (cwd: string, args: readonly string[], failure: Failure): Promise<void> => {
    await assert.rejects(exec(cwd, args), { code: failure.exitCode ?? 128, stderr: failure.stderr });
  };

  return {
    root,
    repo,
    listing,
    fail: (next: readonly Failure[]) => { activeFailures = next; },
    calls: () => callLog.slice(),
    exec,
    assertFails,
  };
}
