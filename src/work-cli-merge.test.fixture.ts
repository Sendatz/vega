import type test from 'node:test';
import { tryExecFixtureGitSync } from './core/git-merge.test.fixture.js';
import { makeFixture as makeCoreFixture, type RepoFixture } from './work-cli.test.fixture.js';

export { envWithoutGh, type RepoFixture } from './work-cli.test.fixture.js';

export function makeFixture(t: test.TestContext, files?: Record<string, string>): RepoFixture {
  return makeCoreFixture(t, files, tryExecFixtureGitSync);
}
