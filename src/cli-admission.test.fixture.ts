import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import type test from 'node:test';
import { automationHoldDir } from './cli-feature-decision.js';
import { installFakeGh, landingEnvironment, landingFeature } from './cli-landing.test.fixture.js';
import { defaultVerdictLedgerPath } from './core/verdict-ledger.js';
import { tryCommitAllLooseSync } from './core/git.js';
import { defaultWorkStorePath, loadWorkStore } from './core/work.js';
import { makeFixture } from './work-cli.test.fixture.js';

export async function reviewed(t: test.TestContext) {
  const verify = landingFeature(['app.test.js'], 'app.test.js');
  const fx = makeFixture(t, { '.svega.json': JSON.stringify({ verify }), 'app.js': 'export const app = 1;\n' });
  const bin = join(fx.root, 'bin');
  const log = join(fx.root, 'calls');
  const writes = join(fx.root, 'writes');
  const env: NodeJS.ProcessEnv = { ...fx.env, ...landingEnvironment(), PATH: `${bin}${delimiter}${fx.env.PATH}`, ADMISSION_LOG: writes };
  const succeed = async (args: string[], cwd = fx.repo) => {
    const result = await fx.run(args, { cwd, env });
    assert.equal(result.code, 0, args.join(' ') + result.stdout + result.stderr);
    return result.stdout;
  };
  await succeed(['task', 'add', 'Cover app', '--change', '--owner', 'builder']);
  const store = defaultWorkStorePath(fx.stateDir());
  const [item] = (await loadWorkStore(store)).items;
  assert.ok(item);
  const cwd = item.binding.worktreeRoot;
  const probe = "require('node:test')('app', () => require('node:assert').equal(require('./app.js').app, 1))";
  await succeed(['task', 'reproduce', 'task-1', '--accept-passing-base', '--', process.execPath, '-e', probe]);
  writeFileSync(join(cwd, 'app.test.js'), probe + '\n');
  if (tryCommitAllLooseSync(cwd, { message: 'cover app' }) === undefined) {
    fx.git(cwd, 'add', 'app.test.js');
    fx.git(cwd, 'commit', '-m', 'cover app');
  }
  const head = fx.git(cwd, 'rev-parse', 'HEAD');
  const trunk = fx.git(fx.repo, 'rev-parse', 'main');
  await succeed(['task', 'run-checks', 'task-1']);
  await succeed(['task', 'record-review', 'task-1', '--pass', '--by', 'reviewer', '--evidence', 'checked the patch']);
  installFakeGh(bin, log, head, trunk);
  await succeed(['task', 'status']);
  await succeed(['trust', 'approve'], cwd);
  Object.assign(env, { SVEGA_PR_HEAD_SHA: head, SVEGA_MERGE_GROUP_SHA: head, SVEGA_MERGE_GROUP_BASE_SHA: trunk });
  const issue = async () => {
    const issued = await succeed(['pr', 'verify-features', '--pr', '42', '--by', 'reviewer', '--json'], cwd);
    const { receiptPath } = JSON.parse(issued) as { receiptPath: string };
    assert.ok(existsSync(receiptPath));
    return receiptPath;
  };
  const run = (args: string[], change: NodeJS.ProcessEnv = {}) => fx.run(args, {
    cwd: args[0] === 'pr' || args[0] === 'land' ? cwd : fx.repo, env: { ...env, ...change },
  });
  const refused = async (args: string[], change?: NodeJS.ProcessEnv) => {
    const result = await run([...args, '--json'], change);
    assert.equal(result.code, 1, args.join(' ') + result.stdout + result.stderr);
    assert.equal(existsSync(writes), false, args.join(' '));
    const report = JSON.parse(result.stdout) as {
      action?: string; impact?: { action: string }; next: string; result?: { status: string; reason: string };
    };
    const expected = change?.ADMISSION_CI === undefined ? 'blocked-no-verdict'
      : args.includes('check-merge') ? 'hold-required-ci' : 'merge';
    assert.equal(report.impact?.action ?? report.action, expected, result.stdout);
    assert.ok(report.next);
    assert.doesNotMatch(report.next, /svega (task|work|pr|land) (merge|land)\b/u);
    if (!args.includes('check-merge')) assert.equal(report.result?.status, 'blocked');
    return report;
  };
  const landed = async (args: string[], queue: boolean) => {
    const result = await run([...args, '--json']);
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.equal(JSON.parse(result.stdout).result.status, queue ? 'queued' : 'merged');
    assert.equal(readFileSync(writes, 'utf8'), `pr merge 42 --squash ${queue ? '--auto ' : ''}--match-head-commit ${head}\n`);
    for (const path of [writes, log, join(bin, 'queued')]) rmSync(path, { force: true });
  };
  const driverRuns = () => readdirSync(join(fx.cacheDir, 'runs')).filter((name) => name.startsWith('feature-driver-')).length;
  return {
    run, refused, landed, issue, head, trunk, driverRuns, store,
    holdDir: automationHoldDir(fx.stateDir()), ledger: defaultVerdictLedgerPath({ evidenceDir: fx.stateDir() }),
  };
}
