import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { execGit } from './core/git.js';
import { withAmbientEnv } from './core/signing-env.js';
import type { GateReport } from './types.js';

const asserted = 'export const size = (value?: string): number => value!.length;\n';

function createFixture(sources: Readonly<Record<string, string>>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-policy-full-')));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  mkdirSync(home);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ATTR_NOSYSTEM: '1',
  };
  initCommittedGitRepo(repo, {
    'package.json': '{"private":true}\n',
    'tsconfig.json': '{"compilerOptions":{"lib":["es5"],"types":[]}}\n',
    ...sources,
  }, 'Add TypeScript project');
  const run = (...args: string[]) => runCliInProcess([...args, '--cwd', repo, '--home', home, '--json'], { cwd: repo, env });
  const cleanup = () => rmSync(root, { recursive: true, force: true });
  return { repo, env, run, cleanup };
}

async function createRecordedRunner(sources: Readonly<Record<string, string>>) {
  const { repo, env, run, cleanup } = createFixture(sources);
  const baseline = await run('baseline', 'record');
  assert.equal(baseline.code, 0, baseline.stderr || baseline.stdout);
  const exec = async (...args: string[]) => {
    const result = await run(...args);
    const report = JSON.parse(result.stdout) as GateReport;
    assert.equal(await withAmbientEnv(env, () => execGit(repo, ['status', '--porcelain', '--untracked-files=all'])), '');
    return {
      code: result.code,
      status: report.status,
      issues: report.checks.flatMap(({ blocking }) => blocking.map(({ file, ruleId }) => `${file} ${ruleId}`)),
      suppressed: report.checks.reduce((total, check) => total + check.suppressedBaselineCount, 0),
    };
  };
  return { exec, cleanup };
}

let sharedSingleFileRunner: Awaited<ReturnType<typeof createRecordedRunner>> | undefined;

before(async () => {
  sharedSingleFileRunner = await createRecordedRunner({ 'src/size.ts': asserted });
});

after(() => {
  sharedSingleFileRunner?.cleanup();
});

for (const command of [['check', '--full']]) {
  test(`${command.join(' ')} reports existing issues despite a matching baseline`, async () => {
    assert.ok(sharedSingleFileRunner);
    assert.deepEqual(await sharedSingleFileRunner.exec(...command), {
      code: 1, status: 'fail', issues: ['src/size.ts ts/no-non-null-assertion'], suppressed: 0,
    });
  });
}
