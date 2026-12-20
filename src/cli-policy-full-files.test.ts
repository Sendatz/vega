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
const clean = 'export const size = (value: string): number => value.length;\n';

let sharedRoot = '';
let sharedExec: ((...args: string[]) => Promise<{
  code: number;
  status: GateReport['status'];
  issues: string[];
  suppressed: number;
}>) | undefined;

before(async () => {
  sharedRoot = realpathSync(mkdtempSync(join(tmpdir(), 'svega-policy-files-')));
  const repo = join(sharedRoot, 'repo');
  const home = join(sharedRoot, 'home');
  mkdirSync(home);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(sharedRoot, 'cache'),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ATTR_NOSYSTEM: '1',
  };
  initCommittedGitRepo(repo, {
    'package.json': '{"private":true}\n',
    'tsconfig.json': '{"compilerOptions":{"lib":["es5"],"types":[]}}\n',
    'src/size.ts': asserted,
    'src/日本 語/size.ts': asserted,
    'src/clean/size.ts': clean,
  }, 'Add TypeScript project');
  const run = (...args: string[]) => runCliInProcess([...args, '--cwd', repo, '--home', home, '--json'], { cwd: repo, env });
  const baseline = await run('baseline', 'record');
  assert.equal(baseline.code, 0, baseline.stderr || baseline.stdout);

  sharedExec = async (...args: string[]) => {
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
});

after(() => {
  if (sharedRoot) rmSync(sharedRoot, { recursive: true, force: true });
});

test('check without --full passes when nothing changed', async () => {
  assert.ok(sharedExec);
  const result = await sharedExec('check');
  assert.deepEqual([result.code, result.status, result.issues], [0, 'pass', []]);
});

test('check --full --files audits only the named files', async () => {
  assert.ok(sharedExec);
  assert.deepEqual(await sharedExec('check', '--full', '--files', 'src/日本 語/size.ts'), {
    code: 1, status: 'fail', issues: ['src/日本 語/size.ts ts/no-non-null-assertion'], suppressed: 0,
  });
  assert.deepEqual(await sharedExec('check', '--full', '--files', 'src/clean/size.ts'), {
    code: 0, status: 'pass', issues: [], suppressed: 0,
  });
});
