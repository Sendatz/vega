import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { tryExecFixtureGitSync } from './core/git-replay.test.fixture.js';
import { defaultVerdictLedgerPath, loadVerdictLedger, pendingRuleApprovalsPath } from './core/verdict-ledger.js';
import { envWithoutGh, makeFixture } from './work-cli.test.fixture.js';
import type { RepoFixture } from './work-cli.test.fixture.js';

const obsoleteTest = "import test from 'node:test';\ntest('obsolete', () => {});\n";

export function standalone(t: TestContext, env: NodeJS.ProcessEnv = {}) {
  const files = { 'app.js': 'export const x = 1;\n', 'obsolete.test.js': obsoleteTest, 'extra.test.js': obsoleteTest };
  const fx = makeFixture(t, files, tryExecFixtureGitSync);
  const baseSha = fx.git(fx.repo, 'rev-parse', 'HEAD');
  fx.git(fx.repo, 'switch', '-qc', 'topic');
  fx.git(fx.repo, 'rm', '-q', 'obsolete.test.js');
  fx.git(fx.repo, 'commit', '-qm', 'Remove obsolete test');
  const runEnv = { ...fx.env, ...env };
  const run = (args: readonly string[]) => fx.run(args, { env: runEnv });
  const json = async (args: readonly string[], code = 0): Promise<unknown> => {
    const result = await run([...args, '--json']);
    assert.equal(result.code, code, result.stderr || result.stdout);
    return JSON.parse(result.stdout);
  };
  const pendingPath = pendingRuleApprovalsPath(defaultVerdictLedgerPath({ evidenceDir: fx.stateDir() }));
  const approve = (pr: string, by: string, ...extra: string[]) => run([
    'pr', 'approve-rule-change', '--current', '--pr', pr, '--owner', 'builder', '--by', by,
    '--reason', 'Obsolete behavior', '--proof', `review/${pr}`, '--base', baseSha, '--json', ...extra,
  ]);
  const review = (pr: string, verifier = 'reviewer', ...extra: string[]) => run([
    'pr', 'record-review', '--pr', pr, '--owner', 'builder', '--verifier', verifier, '--decision', 'pass',
    '--summary', 'Checked', '--evidence', 'ran tests', '--base', baseSha, '--json', ...extra,
  ]);
  const ledger = () => loadVerdictLedger(defaultVerdictLedgerPath({ evidenceDir: fx.stateDir() }));
  const commitFile = (name: string, contents: string) => {
    writeFileSync(join(fx.repo, name), contents);
    fx.git(fx.repo, 'add', '--', name);
    fx.git(fx.repo, 'commit', '-qm', `Update ${name}`);
  };
  return { fx, baseSha, run, json, approve, review, ledger, pendingPath, commitFile };
}

export function readPending(path: string): { version: number; approvals: Array<Record<string, unknown>> } {
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function offlineEnv(fx: RepoFixture): NodeJS.ProcessEnv {
  const env = envWithoutGh(fx.env, fx.root);
  return { ...env, PATH: `${env.PATH}${delimiter}${dirname(process.execPath)}` };
}

export const keepTest = "import test from 'node:test'; import assert from 'node:assert/strict'; import { value } from './app.mjs'; "
  + "test('keep', () => { assert.equal(value(), 2); });\n";
