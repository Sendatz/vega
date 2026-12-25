import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import type { TestContext } from 'node:test';
import { installFakeGh } from './cli-landing-install.test.fixture.js';
import { tryCommitAllLooseSync } from './core/git.js';
import { requiredCiFixture } from './core/required-ci.test.fixture.js';
import { loadVerdictLedger, recordVerdict } from './core/verdict-ledger.js';
import { defaultWorkStorePath, loadWorkStore } from './core/work.js';
import { makeFixture } from './work-cli.test.fixture.js';

const ROOT_KEY = 'synthetic-root-key';
export const PR = '41';
const ASSERTION = "require('node:assert').strictEqual(require('./calc.cjs')(), 1)";
const QUEUE_ABSENCE_ARGS = JSON.stringify([
  'api', 'graphql', '-f',
  'query=query($owner:String!,$name:String!,$branch:String!,$qualified:String!)'
    + '{repository(owner:$owner,name:$name){nameWithOwner ref(qualifiedName:$qualified){name target{oid}} mergeQueue(branch:$branch){id}}}',
  '-f', 'owner=org', '-f', 'name=repo', '-f', 'branch=main', '-f', 'qualified=refs/heads/main',
  '--hostname', 'github.com',
]);
export const REFUSAL = /carries a policy exception.*svega task check-merge <task-id>.*svega task merge <task-id>/u;

export async function reviewedTask(t: TestContext, source: string) {
  const fx = makeFixture(t, {
    'package.json': `${JSON.stringify({ name: 'nest-app', private: true, dependencies: { '@nestjs/core': '11.0.0' } })}\n`,
    'calc.cjs': 'module.exports = () => 0;\n',
  });
  const env: NodeJS.ProcessEnv = { ...fx.env, SVEGA_ROOT_SIGNING_KEY: ROOT_KEY, SVEGA_AUTHORIZED_ROOTS: 'reviewer-root' };
  const ok = async (args: readonly string[]): Promise<string> => {
    const result = await fx.run(args, { env });
    assert.equal(result.code, 0, result.stderr + result.stdout);
    return result.stdout;
  };
  await ok(['task', 'add', 'Fix calc', '--bug', '--expected-result', 'calc returns 1', '--owner', 'ana']);
  const [item] = (await loadWorkStore(defaultWorkStorePath(fx.stateDir()))).items;
  assert.ok(item);
  const { worktreeRoot } = item.binding;
  await ok(['task', 'reproduce', 'task-1', '--', process.execPath, '-e', ASSERTION]);
  writeFileSync(join(worktreeRoot, 'calc.cjs'), 'module.exports = () => 1;\n');
  writeFileSync(join(worktreeRoot, 'read.ts'), source);
  if (tryCommitAllLooseSync(worktreeRoot, { message: 'fix' }) === undefined) {
    fx.git(worktreeRoot, 'add', 'calc.cjs', 'read.ts');
    fx.git(worktreeRoot, 'commit', '-m', 'fix');
  }
  const checked = await fx.run(['task', 'run-checks', 'task-1', '--json'], { env });
  if (checked.code !== 0) {
    const { exceptionTargetId } = JSON.parse(checked.stdout) as { exceptionTargetId: string };
    await ok(['task', 'approve-exception', 'task-1', '--finding', exceptionTargetId, '--by', 'reviewer-root',
      '--reason', 'Narrowed upstream.', '--proof', 'synthetic proof', '--expires-at', '2099-01-01T00:00:00Z']);
    await ok(['task', 'run-checks', 'task-1']);
  }
  await ok(['task', 'record-review', 'task-1', '--pass', '--by', 'reviewer-third', '--evidence', 'ran the assertion']);
  const ledger = join(fx.stateDir(), 'verdicts.json');
  const [record] = await loadVerdictLedger(ledger);
  assert.ok(record);
  await recordVerdict(ledger, { ...record, prRef: PR }, { rootSigningKey: ROOT_KEY, authorizedRoots: ['reviewer-root'] });
  const bin = join(fx.root, 'fake-gh');
  const log = join(fx.root, 'fake-gh.log');
  installFakeGh(bin, log, record.headSha, fx.git(fx.repo, 'rev-parse', 'main'), 41);
  writeFileSync(join(bin, 'gh-api.cjs'), `const fs = require('node:fs');
const args = process.argv.slice(2);
const head = ${JSON.stringify(record.headSha)};
const trunk = ${JSON.stringify(fx.git(fx.repo, 'rev-parse', 'main'))};
const reply = (value) => { fs.appendFileSync(${JSON.stringify(log)}, args.slice(0, 2).join(' ') + '\\n'); process.stdout.write(JSON.stringify(value)); process.exit(0); };
const ci = (${requiredCiFixture.toString()})(args, { repo: 'org/repo', branch: 'main', head, trunk });
if (ci !== undefined) reply(ci);
if (JSON.stringify(args) === ${JSON.stringify(QUEUE_ABSENCE_ARGS)}) {
  reply({ data: { repository: { nameWithOwner: 'org/repo', ref: { name: 'main', target: { oid: trunk } }, mergeQueue: null } } });
}
process.exit(1);
`);
  const cli = (args: readonly string[]) => fx.run(args, { cwd: worktreeRoot, env: { ...env, PATH: `${bin}${delimiter}${fx.env.PATH}` } });
  return {
    record,
    cli,
    calls: (): string[] => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [],
    reset: (): void => {
      rmSync(log, { force: true });
      rmSync(join(fx.stateDir(), 'landing-attempts'), { recursive: true, force: true });
    },
  };
}
