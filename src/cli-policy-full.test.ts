import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { execGit } from './core/git.js';
import type { GateReport } from './types.js';

const asserted = 'export const size = (value?: string): number => value!.length;\n';
const clean = 'export const size = (value: string): number => value.length;\n';

function fixture(t: test.TestContext, sources: Readonly<Record<string, string>>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-policy-full-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  mkdirSync(home);
  const env = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
  };
  initCommittedGitRepo(repo, { 'package.json': '{"private":true}\n', 'tsconfig.json': '{}\n', ...sources },
    'Add TypeScript project');
  const run = (...args: string[]) => runCliInProcess([...args, '--cwd', repo, '--home', home, '--json'], { cwd: repo, env });
  return { repo, run };
}

async function recorded(t: test.TestContext, sources: Readonly<Record<string, string>>) {
  const { repo, run } = fixture(t, sources);
  const baseline = await run('baseline', 'record');
  assert.equal(baseline.code, 0, baseline.stderr || baseline.stdout);
  return async (...args: string[]) => {
    const result = await run(...args);
    const report = JSON.parse(result.stdout) as GateReport;
    assert.equal(await execGit(repo, ['status', '--porcelain', '--untracked-files=all']), '');
    return {
      code: result.code,
      status: report.status,
      issues: report.checks.flatMap(({ blocking }) => blocking.map(({ file, ruleId }) => `${file} ${ruleId}`)),
      suppressed: report.checks.reduce((total, check) => total + check.suppressedBaselineCount, 0),
    };
  };
}

for (const command of [['check', '--full'], ['nightly-audit'], ['nightly-audit', '--full']]) {
  test(`${command.join(' ')} reports existing issues despite a matching baseline`, async (t) => {
    const run = await recorded(t, { 'src/size.ts': asserted });
    assert.deepEqual(await run(...command), {
      code: 1, status: 'fail', issues: ['src/size.ts ts/no-non-null-assertion'], suppressed: 0,
    });
  });
}

test('check without --full passes when nothing changed', async (t) => {
  const run = await recorded(t, { 'src/size.ts': asserted });
  const result = await run('check');
  assert.deepEqual([result.code, result.status, result.issues], [0, 'pass', []]);
});

test('check --full --files audits only the named files', async (t) => {
  const run = await recorded(t, {
    'src/size.ts': asserted,
    'src/日本 語/size.ts': asserted,
    'src/clean/size.ts': clean,
  });
  assert.deepEqual(await run('check', '--full', '--files', 'src/日本 語/size.ts'), {
    code: 1, status: 'fail', issues: ['src/日本 語/size.ts ts/no-non-null-assertion'], suppressed: 0,
  });
  assert.deepEqual(await run('check', '--full', '--files', 'src/clean/size.ts'), {
    code: 0, status: 'pass', issues: [], suppressed: 0,
  });
});
