import { tryExecFixtureGitSync as tryExecMergeGitSync } from './git-merge.test.fixture.js';
import { tryExecFixtureGitSync as tryExecReplayGitSync } from './git-replay.test.fixture.js';
import { tryExecFixtureGitSync as tryExecResetGitSync } from './git-reset.test.fixture.js';
import { gitCommandIndex } from './git.js';

export function tryExecFixtureGitSync(
  cwd: string,
  callerArgs: readonly string[],
  envOverride?: NodeJS.ProcessEnv,
): string | undefined {
  const command = callerArgs[gitCommandIndex(callerArgs)];
  if (command === 'merge') return tryExecMergeGitSync(cwd, callerArgs, envOverride);
  const execute = command === 'reset' ? tryExecResetGitSync : tryExecReplayGitSync;
  return execute(cwd, callerArgs, envOverride);
}
