import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { runCli } from './cli-main.js';
import { initCommittedGitRepo } from './cli-test-runner.test.fixture.js';
import { tryExecGitSyncInProcess } from './core/git.js';
import { withAmbientEnv } from './core/signing-env.js';

export const isolatedCliEnv: NodeJS.ProcessEnv = {
  PATH: `${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};

export async function invoke(...args: string[]): Promise<{
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}> {
  let stdout = '';
  let stderr = '';
  const code = await withAmbientEnv(isolatedCliEnv, () => runCli(args, {
    env: isolatedCliEnv,
    stdout: (data) => { stdout += data; },
    stderr: (data) => { stderr += data; },
  }));
  return { code, stdout, stderr };
}

export function fixture(t: TestContext): {
  readonly cwd: string;
  readonly home: string;
  readonly root: string;
  readonly git: (...args: string[]) => Buffer;
} {
  const root = mkdtempSync(join(tmpdir(), 'svega-cli-pure-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  const home = join(root, 'home');
  mkdirSync(cwd);
  mkdirSync(home);
  const git = (...args: string[]): Buffer => {
    const fast = tryExecGitSyncInProcess(cwd, args, isolatedCliEnv);
    if (fast === undefined) {
      throw new Error(`Unsupported in-process git fixture command: git ${args.join(' ')}`);
    }
    return Buffer.from(fast, 'utf8');
  };
  initCommittedGitRepo(cwd, {}, 'Initial commit');
  return { cwd, home, root, git };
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

