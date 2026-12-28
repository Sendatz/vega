import { tryExecFixtureGitSync as tryExecPathGitSync } from './git-paths.test.fixture.js';
import { tryExecFixtureGitSync as tryExecResetGitSync } from './git-reset.test.fixture.js';
import { gitCommandIndex } from './git.js';

export function tryExecFixtureGitSync(
  cwd: string,
  callerArgs: readonly string[],
  envOverride?: NodeJS.ProcessEnv,
): string | undefined {
  const execute = callerArgs[gitCommandIndex(callerArgs)] === 'reset' ? tryExecResetGitSync : tryExecPathGitSync;
  return execute(cwd, callerArgs, envOverride);
}
