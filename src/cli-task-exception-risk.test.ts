import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { requiredCiFixture } from './core/required-ci.test.fixture.js';
import { activateRiskFakeGh, ensureSharedRiskLandingGhShim, landingEnvironment, landingFeature } from './cli-landing.test.fixture.js';
import { tryCommitAllLooseSync, tryResolveLooseHeadSync } from './core/git.js';
import { defaultWorkStorePath, loadWorkStore } from './core/work.js';
import type { LandingRiskVerdict } from './core/risk-policy.js';
import { makeFixture } from './work-cli.test.fixture.js';

const MANUAL_ONLY = 'policy exception allows only manual landing after human review';
const EXCEPTED = 'export const read = (x?: number): number => x!;\n';
const CLEAN = 'export const read = (x: number): number => x;\n';
const ASSERTION = "require('node:assert').strictEqual(require('./calc.cjs')(), 1)";
const SEARCH_TEST = "require('node:test')('calc', () => {});\n";

function activateQueueAbsenceGh(bin: string, log: string, head: string, trunk: string): void {
  activateRiskFakeGh(bin, log, head, trunk);
  writeFileSync(join(bin, 'gh-queue-absence'), '1');
  const queueAbsenceArgs = [
    'api', 'graphql', '-f',
    'query=query($owner:String!,$name:String!,$branch:String!,$qualified:String!)'
      + '{repository(owner:$owner,name:$name){nameWithOwner ref(qualifiedName:$qualified){name target{oid}} mergeQueue(branch:$branch){id}}}',
    '-f', 'owner=org', '-f', 'name=repo', '-f', 'branch=main', '-f', 'qualified=refs/heads/main',
    '--hostname', 'github.com',
  ];
  const queueAbsence = {
    data: { repository: { nameWithOwner: 'org/repo', ref: { name: 'main', target: { oid: trunk } }, mergeQueue: null } },
  };
  writeFileSync(join(bin, 'gh-api.cjs'), `const fs = require('node:fs');
const args = process.argv.slice(2);
const log = ${JSON.stringify(log)};
const respond = value => { fs.appendFileSync(log, args.slice(0, 2).join(' ') + '\\n'); process.stdout.write(JSON.stringify(value)); process.exit(0); };
const requiredCiFixture = (${requiredCiFixture.toString()});
const ci = requiredCiFixture(args, { repo: 'org/repo', branch: 'main', head: ${JSON.stringify(head)}, trunk: ${JSON.stringify(trunk)} });
if (ci !== undefined) respond(ci);
if (JSON.stringify(args) === JSON.stringify(${JSON.stringify(queueAbsenceArgs)})) respond(${JSON.stringify(queueAbsence)});
fs.appendFileSync(log, 'rejected ' + JSON.stringify(args.slice(0, 2)) + '\\n');
process.exit(1);
`);
}

async function reviewedTask(t: TestContext, source: string, extra: Readonly<Record<string, string>> = {}) {
  const overlay = { guard: { protectedPaths: [{
    id: 'secrets', pattern: 'secrets/**', reason: 'Secrets need review.', enforce: 'default', suggestedCommand: 'ask a maintainer',
  }] } };
  const fx = makeFixture(t, {
    'package.json': `${JSON.stringify({ name: 'nest-app', private: true, dependencies: { '@nestjs/core': '11.0.0' } })}\n`,
    'calc.cjs': 'module.exports = () => 0;\n',
    '.svega.json': JSON.stringify(source === CLEAN
      ? { ...overlay, verify: landingFeature(['calc.cjs', 'calc.test.cjs', 'read.ts'], 'calc.test.cjs', true) } : overlay),
  });
  const bin = join(fx.root, 'fake-bin');
  const log = join(fx.root, 'gh.log');
  mkdirSync(bin);
  symlinkSync(ensureSharedRiskLandingGhShim(), join(bin, 'gh'));
  const env: NodeJS.ProcessEnv = {
    ...fx.env, ...(source === CLEAN ? landingEnvironment('reviewer-third') : {}), PATH: `${bin}${delimiter}${fx.env.PATH}`,
    SVEGA_ROOT_SIGNING_KEY: 'synthetic-root-key', SVEGA_AUTHORIZED_ROOTS: 'reviewer-root',
  };
  const task = (...args: string[]) => fx.run(['task', ...args], { env });
  const succeed = async (...args: string[]) => {
    const result = await task(...args);
    assert.equal(result.code, 0, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
  };
  await succeed('add', 'Fix calc', '--bug', '--expected-result', 'calc returns 1', '--owner', 'ana');
  const [item] = (await loadWorkStore(defaultWorkStorePath(fx.stateDir()))).items;
  assert.ok(item);
  const worktree = item.binding.worktreeRoot;
  await succeed('reproduce', 'task-1', '--', process.execPath, '-e', ASSERTION);
  const files = { 'calc.cjs': 'module.exports = () => 1;\n', 'calc.test.cjs': SEARCH_TEST, 'read.ts': source, ...extra };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(worktree, path)), { recursive: true });
    writeFileSync(join(worktree, path), content);
  }
  if (tryCommitAllLooseSync(worktree, { message: 'fix calc' }) === undefined) {
    fx.git(worktree, 'add', '-A');
    fx.git(worktree, 'commit', '-m', 'fix calc');
  }
  if (source === EXCEPTED) {
    const failed = await task('run-checks', 'task-1', '--json');
    const { exceptionTargetId } = JSON.parse(failed.stdout) as { exceptionTargetId: string };
    await succeed('approve-exception', 'task-1', '--finding', exceptionTargetId, '--by', 'reviewer-root',
      '--reason', 'Narrowed upstream.', '--proof', 'synthetic proof', '--expires-at', '2099-01-01T00:00:00Z');
  }
  await succeed('run-checks', 'task-1');
  await succeed('record-review', 'task-1', '--pass', '--by', 'reviewer-third', '--evidence', 'ran the assertion');
  activateQueueAbsenceGh(
    bin,
    log,
    tryResolveLooseHeadSync(worktree) ?? fx.git(worktree, 'rev-parse', 'HEAD'),
    tryResolveLooseHeadSync(fx.repo) ?? fx.git(fx.repo, 'rev-parse', 'main'),
  );
  if (source === CLEAN) {
    env.SVEGA_PR_HEAD_SHA = fx.git(worktree, 'rev-parse', 'HEAD');
    await succeed('check-merge', 'task-1');
    for (const args of [['trust', 'approve'], ['pr', 'verify-features', '--pr', '42', '--by', 'reviewer-third', '--json']]) {
      const result = await fx.run(args, { cwd: worktree, env });
      assert.equal(result.code, 0, result.stdout + result.stderr);
    }
  }
  const ghCalls = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
  const report = async (...args: string[]) => {
    const result = await task(...args, '--json');
    const output = JSON.parse(result.stdout) as {
      risk: LandingRiskVerdict; next: string; result?: { status: string; reason: string };
    };
    return { code: result.code, ...output };
  };
  return { task, report, ghCalls };
}

test('an exception makes an otherwise automatic landing manual only', async (t) => {
  const s = await reviewedTask(t, EXCEPTED);
  const risk = { tier: 'medium', decision: 'human-review', reasons: ['change is within auto-merge limits', MANUAL_ONLY] };

  const refused = await s.report('merge', 'task-1', '--risk-auto');
  assert.equal(refused.code, 1);
  assert.equal(refused.result?.status, 'blocked');
  assert.match(refused.result.reason, /^Risk policy \(medium\/human-review\).*exception/u);
  assert.deepEqual(refused.risk, risk);
  assert.deepEqual(s.ghCalls(), []);

  const gated = await s.report('check-merge', 'task-1', '--risk-auto');
  assert.equal(gated.code, 1);
  assert.deepEqual(gated.risk, risk);
  assert.match(gated.next, /human review/u);

  const preview = await s.task('check-merge', 'task-1');
  assert.equal(preview.code, 0, preview.stdout + preview.stderr);
  assert.ok(preview.stdout.includes(`Risk: medium (human-review) — change is within auto-merge limits; ${MANUAL_ONLY}`), preview.stdout);

  for (const flags of [['--auto-merge'], ['--risk-auto', '--auto-merge']]) {
    const queued = await s.report('merge', 'task-1', ...flags);
    assert.equal(queued.code, 1);
    assert.match(queued.result?.reason ?? '', /exception/iu);
  }
  assert.equal(s.ghCalls().includes('pr merge'), false);

  const manual = await s.report('merge', 'task-1');
  assert.equal(manual.code, 0);
  assert.equal(s.ghCalls().filter((call) => call === 'pr merge').length, 1);
});

test('an exception keeps a stricter risk verdict and its reasons', async (t) => {
  const s = await reviewedTask(t, EXCEPTED, { 'secrets/key.txt': 'placeholder\n' });
  const preview = await s.report('check-merge', 'task-1', '--risk-auto');
  assert.equal(preview.code, 1);
  assert.deepEqual(preview.risk, {
    tier: 'high', decision: 'human-review', reasons: ['protected paths changed: secrets/key.txt', MANUAL_ONLY],
  });
});

test('a task without an exception keeps its automatic landing', async (t) => {
  const s = await reviewedTask(t, CLEAN);
  const preview = await s.report('check-merge', 'task-1', '--risk-auto');
  assert.equal(preview.code, 0);
  assert.deepEqual(preview.risk, { tier: 'low', decision: 'auto-merge', reasons: ['change is within auto-merge limits'] });
  assert.equal(preview.next, 'svega task merge task-1');
  const merged = await s.report('merge', 'task-1', '--risk-auto');
  assert.equal(merged.code, 0);
  assert.equal(s.ghCalls().filter((call) => call === 'pr merge').length, 1);
});
