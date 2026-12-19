import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { requiredCiFixture } from './core/required-ci.test.fixture.js';
import { defaultVerdictLedgerPath, loadVerdictLedger } from './core/verdict-ledger.js';
import { defaultWorkStorePath } from './core/work.js';
import { envWithoutGh, makeFixture } from './work-cli.test.fixture.js';

const REJECTED = /This change was already rejected\. Modify the change and run checks again\./;

interface StoredItem {
  readonly id: string;
  readonly stage: string;
  readonly pr?: number;
  readonly binding: { readonly worktreeRoot: string };
}

const fakeGh = `#!${process.execPath}
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.SVEGA_TEST_GH_LOG, JSON.stringify(args) + '\\n');
const requiredCiFixture = (${requiredCiFixture.toString()});
const git = (...a) => execFileSync('git', a, { encoding: 'utf8' }).trim();
const read = path => fs.existsSync(path) ? fs.readFileSync(path, 'utf8') : undefined;
const is = (...expected) => args.length === expected.length && expected.every((value, index) => args[index] === value);
const reply = value => { process.stdout.write(JSON.stringify(value)); process.exit(0); };
const reject = () => { process.stderr.write('unexpected gh call'); process.exit(1); };
const branch = read(process.env.SVEGA_TEST_GH_BRANCH);
if (branch === undefined || git('symbolic-ref', '--short', 'HEAD') !== branch) reject();
const linked = read(process.env.SVEGA_TEST_GH_NUMBER);
const head = git('rev-parse', 'HEAD');
const trunk = git('rev-parse', 'refs/heads/main');

const branchView = ['number,state,headRefOid', 'number,state,headRefOid,mergedAt,mergeCommit,statusCheckRollup']
  .some(fields => is('pr', 'view', branch, '--json', fields));
if (branchView) {
  if (linked === undefined) {
    process.stderr.write('no pull requests found');
    process.exit(1);
  }
  reply({ number: Number(linked), state: 'OPEN', headRefOid: head, mergedAt: null, mergeCommit: null, statusCheckRollup: [] });
}
if (linked !== '42' && linked !== '43') reject();
if (args[0] === 'api') {
  if (args.at(-2) !== '--hostname' || args.at(-1) !== 'github.com') reject();
  const response = requiredCiFixture(args, { repo: 'lab/repo', branch: 'main', head, trunk });
  if (response === undefined) reject();
  reply(response);
}
if (is('repo', 'view', '--json', 'defaultBranchRef,nameWithOwner,url')) {
  reply({ defaultBranchRef: { name: 'main', target: { oid: trunk } }, nameWithOwner: 'lab/repo', url: 'https://github.com/lab/repo' });
}
if (is('pr', 'view', linked, '--json', 'state,mergedAt,baseRefName,headRefOid,baseRefOid')) {
  reply({ state: 'OPEN', mergedAt: null, baseRefName: 'main', headRefOid: head, baseRefOid: trunk });
}
reject();
`;

const shimDir = mkdtempSync(join(tmpdir(), 'svega-review-standalone-gh-'));
process.once('exit', () => {
  try { rmSync(shimDir, { recursive: true, force: true }); } catch {}
});
const sharedGh = join(shimDir, 'gh');
writeFileSync(sharedGh, fakeGh, { mode: 0o755 });

async function standaloneFixture(t: test.TestContext) {
  const fx = makeFixture(t, { 'app.js': "export const admission = 'initial';\n" });
  const bin = join(fx.root, 'fake-bin');
  const numberPath = join(fx.root, 'pr-number');
  const branchPath = join(fx.root, 'pr-branch');
  const logPath = join(fx.root, 'gh-calls');
  mkdirSync(bin);
  symlinkSync(sharedGh, join(bin, 'gh'));
  const offline = envWithoutGh(fx.env, fx.root);
  const env = {
    ...offline, SVEGA_TEST_GH_NUMBER: numberPath, SVEGA_TEST_GH_BRANCH: branchPath, SVEGA_TEST_GH_LOG: logPath,
    PATH: [bin, join(fx.root, 'no-gh-bin'), dirname(process.execPath)].join(delimiter) };

  const run = (...args: string[]) => fx.run(args, { env });
  const succeed = async (...args: string[]) => {
    const result = await run(...args);
    assert.equal(result.code, 0, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
    return result;
  };

  await succeed('task', 'add', 'Admit verified work', '--change', '--owner', 'builder');
  await succeed(
    'task', 'reproduce', 'task-1', '--accept-passing-base', '--', process.execPath, '--test-reporter=tap',
    '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import test from 'node:test';
      test('app.js exports a legal admission value', async () => {
        const { admission } = await import('./app.js');
        assert.ok(['initial', 'rejected-a', 'rejected-b', 'corrected-c'].includes(admission), String(admission));
      });
    `,
  );
  const workPath = defaultWorkStorePath(fx.stateDir());
  const ledgerPath = defaultVerdictLedgerPath({ evidenceDir: fx.stateDir() });
  const item = (): StoredItem => {
    const store = JSON.parse(readFileSync(workPath, 'utf8')) as { readonly items: readonly StoredItem[] };
    const stored = store.items[0];
    assert.ok(stored);
    return stored;
  };
  const worktree = item().binding.worktreeRoot;
  const branch = fx.git(worktree, 'symbolic-ref', '--short', 'HEAD');
  writeFileSync(branchPath, branch);

  const commit = (value: string) => {
    writeFileSync(join(worktree, 'app.js'), `export const admission = '${value}';\n`);
    fx.git(worktree, 'add', 'app.js');
    fx.git(worktree, 'commit', '-m', `set admission ${value}`);
    return { headSha: fx.git(worktree, 'rev-parse', 'HEAD'), treeSha: fx.git(worktree, 'rev-parse', 'HEAD^{tree}') };
  };
  const review = (prRef: string, decision: 'pass' | 'fail') => fx.run([
    'pr', 'record-review', '--pr', prRef, '--owner', 'builder', '--verifier', 'reviewer',
    '--decision', decision, '--summary', `admission ${decision}`, '--evidence', 'exercised the reviewed head',
  ], { cwd: worktree, env });
  const approveTask = async () => {
    await succeed('task', 'run-checks', 'task-1');
    await succeed('task', 'record-review', 'task-1', '--pass', '--by', 'reviewer', '--evidence', 'exercised admission');
    assert.equal(item().stage, 'review-passed');
  };
  const link = (pr: number) => writeFileSync(numberPath, String(pr));
  const persistLink = (pr: number) => {
    const store = JSON.parse(readFileSync(workPath, 'utf8')) as { readonly items: readonly StoredItem[] };
    writeFileSync(workPath, JSON.stringify({ ...store, items: store.items.map((entry) => ({ ...entry, pr })) }));
  };
  const ghCalls = (): string[][] => existsSync(logPath)
    ? readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[])
    : [];

  let seen = 0;
  const newGhCalls = () => {
    const calls = ghCalls().slice(seen);
    seen += calls.length;
    return calls;
  };
  const branchRead = ['pr', 'view', branch, '--json', 'number,state,headRefOid,mergedAt,mergeCommit,statusCheckRollup'];
  const assertMergeReads = (pr: string, headSha: string) => {
    const calls = newGhCalls();
    const query = calls.at(-1)?.[5] ?? '';
    assert.match(query, /^query=query\(/);
    const host = ['--hostname', 'github.com'];
    assert.deepEqual(calls, [
      branchRead,
      ['repo', 'view', '--json', 'defaultBranchRef,nameWithOwner,url'],
      ['pr', 'view', pr, '--json', 'state,mergedAt,baseRefName,headRefOid,baseRefOid'],
      ['api', 'repos/lab/repo/branches/main', ...host],
      ['api', 'repos/lab/repo/rules/branches/main?per_page=100', '--paginate', '--slurp', ...host],
      ['api', 'graphql', '--paginate', '--slurp', '-f', query, '-f', 'owner=lab', '-f', 'repo=repo',
        '-f', `oid=${headSha}`, ...host],
    ]);
  };

  return { run, succeed, item, commit, review, approveTask, link, persistLink, newGhCalls, branchRead, assertMergeReads, workPath, ledgerPath };
}

test('a standalone PR rejection survives a later rejection, a return and late task linking', async (t) => {
  const fx = await standaloneFixture(t);

  const rejectedA = fx.commit('rejected-a');
  const failedA = await fx.review('#42', 'fail');
  assert.equal(failedA.code, 0, failedA.stderr);
  const rejectedB = fx.commit('rejected-b');
  const failedB = await fx.review('42', 'fail');
  assert.equal(failedB.code, 0, failedB.stderr);

  const returned = fx.commit('rejected-a');
  assert.equal(returned.treeSha, rejectedA.treeSha);
  assert.notEqual(returned.headSha, rejectedA.headSha);

  const records = await loadVerdictLedger(fx.ledgerPath);
  assert.equal(records.length, 1);
  assert.deepEqual(
    records[0]?.rejectionHistory?.map(({ headSha, treeSha }) => ({ headSha, treeSha })),
    [rejectedA, rejectedB],
  );

  const ledgerBefore = readFileSync(fx.ledgerPath);
  for (const prRef of ['42', '#42']) {
    const refused = await fx.review(prRef, 'pass');
    assert.notEqual(refused.code, 0, refused.stdout);
    assert.match(refused.stderr, REJECTED);
  }
  assert.deepEqual(readFileSync(fx.ledgerPath), ledgerBefore);

  await fx.approveTask();
  const approved = readFileSync(fx.workPath);
  assert.deepEqual(fx.newGhCalls(), []);

  fx.link(43);
  const unrelated = await fx.succeed('work', 'check-merge', 'task-1', '--trunk', 'main');
  assert.match(unrelated.stdout, /^Trunk impact: merge$/m);
  fx.assertMergeReads('43', returned.headSha);

  fx.link(42);
  for (const persisted of [false, true]) {
    const commands = [
      ['work', 'check-merge', 'task-1', '--trunk', 'main'],
      ['work', 'land', 'task-1', '--trunk', 'main'],
      ['task', 'status', '--json'],
      ['task', 'next', '--json'],
    ];
    for (const command of commands) {
      writeFileSync(fx.workPath, approved);
      if (persisted) fx.persistLink(42);
      const observed = await fx.run(...command);
      const output = `${observed.stdout}\n${observed.stderr}`;
      assert.doesNotMatch(output, /Trunk impact: merge|task merge task-1/, command.join(' '));
      if (command[0] === 'work') {
        assert.equal(observed.code, 1, output);
        assert.match(observed.stderr, /Cannot check merge for task-1 in stage in-progress/);
      } else assert.equal(observed.code, 0, output);
      assert.equal(fx.item().stage, 'in-progress', command.join(' '));
      assert.deepEqual(fx.newGhCalls(), [fx.branchRead], command.join(' '));
    }
  }

  const corrected = fx.commit('corrected-c');
  await fx.approveTask();
  const passed = await fx.review('#42', 'pass');
  assert.equal(passed.code, 0, passed.stderr);
  assert.deepEqual(fx.newGhCalls(), []);
  const landable = await fx.succeed('work', 'check-merge', 'task-1', '--trunk', 'main');
  assert.match(landable.stdout, /^Trunk impact: merge$/m);
  fx.assertMergeReads('42', corrected.headSha);
  const stored = (await loadVerdictLedger(fx.ledgerPath)).find(({ prRef }) => prRef === '#42');
  assert.equal(stored?.headSha, corrected.headSha);
  assert.equal(stored?.rejectionHistory?.length, 2);

  assert.deepEqual(fx.newGhCalls(), []);
});
