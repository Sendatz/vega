import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { installFakeGh } from './cli-landing.test.fixture.js';
import { requiredCiFixture } from './core/required-ci.test.fixture.js';
import { loadVerdictLedger, recordVerdict } from './core/verdict-ledger.js';
import { defaultWorkStorePath, loadWorkStore } from './core/work.js';
import { makeFixture } from './work-cli.test.fixture.js';

const ROOT_KEY = 'synthetic-root-key';
const PR = '41';
const ASSERTION = "require('node:assert').strictEqual(require('./calc.cjs')(), 1)";
const QUEUE_ABSENCE_ARGS = JSON.stringify([
  'api', 'graphql', '-f',
  'query=query($owner:String!,$name:String!,$branch:String!,$qualified:String!)'
    + '{repository(owner:$owner,name:$name){nameWithOwner ref(qualifiedName:$qualified){name target{oid}} mergeQueue(branch:$branch){id}}}',
  '-f', 'owner=org', '-f', 'name=repo', '-f', 'branch=main', '-f', 'qualified=refs/heads/main',
  '--hostname', 'github.com',
]);
const REFUSAL = /carries a policy exception.*svega task check-merge <task-id>.*svega task merge <task-id>/u;

async function reviewedTask(t: TestContext, source: string) {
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
  fx.git(worktreeRoot, 'add', 'calc.cjs', 'read.ts');
  fx.git(worktreeRoot, 'commit', '-m', 'fix');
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
    reset: (): void => rmSync(log, { force: true }),
  };
}

test('generic and legacy landing refuse a verdict carrying an exception before any GitHub call', async (t) => {
  const s = await reviewedTask(t, 'export const read = (x?: number): number => x!;\n');
  assert.ok(s.record.exception);
  const commands: readonly (readonly string[])[] = [
    ['pr', 'check-merge', '--pr', PR],
    ['pr', 'check-merge', '--pr', `#${PR}`, '--stacked'],
    ['pr', 'check-merge', '--pr', PR, '--mode', 'stack', '--json'],
    ['pr', 'merge', '--pr', PR],
    ['pr', 'merge', '--pr', PR, '--dry-run'],
    ['pr', 'merge', '--pr', PR, '--auto-merge'],
    ['pr', 'merge', '--pr', PR, '--merge-queue'],
    ['land', 'check', '--pr', PR],
    ['land', 'check-merge', '--pr', PR, '--mode', 'stack'],
    ['land', 'merge', '--pr', PR],
    ['land', 'merge', '--pr', PR, '--mode', 'full'],
    ['land', 'merge', '--pr', PR, '--mode', 'stack'],
    ['land', 'merge', '--pr', PR, '--mode', 'full', '--auto-merge'],
  ];
  for (const command of commands) {
    s.reset();
    const result = await s.cli(command);
    assert.equal(result.code, 1, `${command.join(' ')}\n${result.stderr}${result.stdout}`);
    assert.match(result.stderr, REFUSAL, command.join(' '));
    assert.equal(result.stdout, '', command.join(' '));
    assert.deepEqual(s.calls(), [], command.join(' '));
  }

  s.reset();
  const preview = await s.cli(['task', 'check-merge', 'task-1']);
  assert.equal(preview.code, 0, preview.stderr + preview.stdout);
  const merged = await s.cli(['task', 'merge', 'task-1']);
  assert.equal(merged.code, 0, merged.stderr + merged.stdout);
  assert.ok(s.calls().includes('pr merge'), s.calls().join('\n'));
});

test('generic and legacy landing keep accepting an ordinary review', async (t) => {
  const s = await reviewedTask(t, 'export const read = (x: number): number => x;\n');
  assert.equal(s.record.exception, undefined);
  for (const command of [['pr', 'check-merge'], ['pr', 'merge'], ['land', 'check'], ['land', 'merge', '--mode', 'full']]) {
    s.reset();
    const result = await s.cli([...command, '--pr', PR]);
    assert.equal(result.code, 0, `${command.join(' ')}\n${result.stderr}${result.stdout}`);
    assert.equal(s.calls().includes('pr merge'), command.includes('merge'), command.join(' '));
    s.reset();
  }
});
