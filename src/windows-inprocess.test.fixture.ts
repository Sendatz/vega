import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { hermeticGitEnv, initCommittedGitRepo } from './cli-test-runner.test.fixture.js';
import { tryExecGitSyncInProcess } from './core/git.js';

export const env = { PATH: process.env.PATH, ...hermeticGitEnv };
export const commit = '-c user.name=T -c user.email=t@localhost commit';

export function windowsRoot(t: TestContext): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-win-inprocess-')));
  const { platform } = process;
  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.after(() => Object.defineProperty(process, 'platform', { value: platform }));
  Object.defineProperty(process, 'platform', { value: 'win32' });
  return root;
}

export function windowsFixture(t: TestContext) {
  const { platform } = process;
  const root = windowsRoot(t);
  Object.defineProperty(process, 'platform', { value: platform });
  initCommittedGitRepo(root, { 'src/lib/a.txt': 'a\n' });
  Object.defineProperty(process, 'platform', { value: 'win32' });
  return { root, git: (args: string, gitEnv: NodeJS.ProcessEnv = env) => tryExecGitSyncInProcess(root, args.split(' '), gitEnv)?.trim() };
}
