import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tryExecFixtureGitSync as tryExecFileGitSync } from './git-files.test.fixture.js';
import { tryExecFixtureGitSync as tryExecHistoryGitSync } from './git-history.test.fixture.js';
import { gitCommandIndex } from './git.js';

const setupCommands: ReadonlySet<string> = new Set([
  'checkout', 'switch', 'restore', 'rebase', 'mv', 'merge', 'reset', 'cherry-pick', 'clean', 'rm',
  'init', 'config', 'update-index', 'hash-object', 'tag',
]);

export function isFixtureSetupCommand(args: readonly string[]): boolean {
  const [command] = args;
  return command !== undefined
    && (setupCommands.has(command) || (command === 'branch' && args[1]?.startsWith('--set-upstream-to') === true));
}

export function tryExecFixtureGitSync(
  cwd: string,
  callerArgs: readonly string[],
  envOverride?: NodeJS.ProcessEnv,
): string | undefined {
  const command = callerArgs[gitCommandIndex(callerArgs)];
  const execute = command === 'cherry-pick' || command === 'merge' || command === 'rebase' || command === 'reset'
    ? tryExecHistoryGitSync
    : tryExecFileGitSync;
  return execute(cwd, callerArgs, envOverride);
}

export function execFixtureGit(cwd: string, args: readonly string[]): string {
  const output = tryExecFixtureGitSync(cwd, args, {
    PATH: process.env.PATH ?? process.env.Path,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
  });
  if (output === undefined) throw new Error(`Fixture Git cannot run in process: git ${args.join(' ')}`);
  return output;
}

export function checkoutKeepingFile(repoRoot: string, commit: string, path: string): void {
  const file = join(repoRoot, path);
  const content = readFileSync(file);
  execFixtureGit(repoRoot, ['checkout', '--detach', commit]);
  writeFileSync(file, content);
  execFixtureGit(repoRoot, ['add', path]);
}
