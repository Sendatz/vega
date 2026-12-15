import assert from 'node:assert/strict';
import test from 'node:test';
import { readPrRequiredCi, readTargetRequiredCi, type PrRequiredCiInput } from './pr-required-ci.js';
import type { RequiredCiExecutor } from './read-required-ci.js';

const ROOT = '/repo';
const OWNER = 'acme';
const NAME = 'widget';
const HEAD = 'b'.repeat(40);
const TRUNK = 'a'.repeat(40);
const OLD_BASE = 'c'.repeat(40);
const URL = `https://github.com/${OWNER}/${NAME}`;

type Call = { readonly command: string; readonly args: readonly string[]; readonly cwd: string };

function fakeExecutor(responses: readonly unknown[]): { readonly executor: RequiredCiExecutor; readonly calls: Call[] } {
  const calls: Call[] = [];
  let index = 0;
  const executor: RequiredCiExecutor = async (command, args, options) => {
    calls.push({ command, args, cwd: options.cwd });
    const response = responses[index++];
    if (response instanceof Error) throw response;
    return { stdout: typeof response === 'string' ? response : JSON.stringify(response) };
  };
  return { executor, calls };
}

function repo(defaultBranch = 'main', trunkSha = TRUNK) {
  return { defaultBranchRef: { name: defaultBranch, target: { oid: trunkSha } }, nameWithOwner: `${OWNER}/${NAME}`, url: URL };
}

function pr(overrides: Readonly<Record<string, unknown>> = {}) {
  return { state: 'OPEN', mergedAt: null, baseRefName: 'main', headRefOid: HEAD, baseRefOid: OLD_BASE, ...overrides };
}

function noChecksResponses(): readonly unknown[] {
  return [
    { name: 'main', commit: { sha: TRUNK }, protection: { required_status_checks: { contexts: [], checks: [] } } },
    [[]],
  ];
}

function input(executor: RequiredCiExecutor, overrides: Partial<PrRequiredCiInput> = {}): PrRequiredCiInput {
  return { repoRoot: ROOT, prNumber: 7, headSha: HEAD, trunkSha: TRUNK, executor, ...overrides };
}

test('binds an open PR to the live trunk while allowing an older PR base', async () => {
  const { executor, calls } = fakeExecutor([repo(), pr(), ...noChecksResponses()]);
  assert.deepEqual(await readPrRequiredCi(input(executor)), { status: 'none-required' });
  assert.equal(calls.length, 4);
  assert.deepEqual(calls.slice(0, 2).map(call => call.args), [
    ['repo', 'view', '--json', 'defaultBranchRef,nameWithOwner,url'],
    ['pr', 'view', '7', '--json', 'state,mergedAt,baseRefName,headRefOid,baseRefOid'],
  ]);
  assert.ok(calls.every(call => call.command === 'gh' && call.cwd === ROOT));
  assert.ok(calls.slice(2).every(call => call.args[0] === '--hostname' && call.args[1] === 'github.com'));
});

test('rejects invalid PR numbers and commit identities before IO', async () => {
  for (const change of [{ prNumber: 0 }, { prNumber: Number.MAX_SAFE_INTEGER + 1 }, { headSha: HEAD.toUpperCase() }, { trunkSha: 'bad' }]) {
    const { executor, calls } = fakeExecutor([]);
    assert.equal((await readPrRequiredCi(input(executor, change))).status, 'list-unreadable');
    assert.equal(calls.length, 0);
  }
});

test('rejects stale trunk, closed or mismatched PRs and invalid repository identity', async () => {
  const cases: readonly (readonly [unknown, unknown, number])[] = [
    [repo('main', OLD_BASE), pr(), 1],
    [repo(), pr({ state: 'CLOSED' }), 2],
    [repo(), pr({ mergedAt: '2026-12-01T00:00:00Z' }), 2],
    [repo(), pr({ baseRefName: 'release' }), 2],
    [repo(), pr({ headRefOid: OLD_BASE }), 2],
    [{ ...repo(), nameWithOwner: null }, pr(), 1],
  ];
  for (const [repository, pullRequest, expectedCalls] of cases) {
    const { executor, calls } = fakeExecutor([repository, pullRequest, ...noChecksResponses()]);
    assert.equal((await readPrRequiredCi(input(executor))).status, 'list-unreadable');
    assert.equal(calls.length, expectedCalls);
  }
});

test('keeps API reads on the supplied enterprise host and rejects URL identity mismatches', async () => {
  const enterpriseUrl = 'https://git.example.test:8443/acme/widget';
  const { executor, calls } = fakeExecutor([
    { ...repo(), url: enterpriseUrl }, pr(), ...noChecksResponses(),
  ]);
  assert.deepEqual(await readPrRequiredCi(input(executor)), { status: 'none-required' });
  const apiCalls = calls.filter(call => call.args.includes('api'));
  assert.ok(apiCalls.length > 0);
  assert.ok(apiCalls.every(call => call.args[0] === '--hostname' && call.args[1] === 'git.example.test:8443'));
  for (const url of ['http://github.com/acme/widget', 'https://user@github.com/acme/widget',
    'https://github.com/acme/other', 'https://github.com/acme/widget?x=1', 'https://github.com/acme/widget#x']) {
    const invalid = { ...repo(), url };
    const attempt = fakeExecutor([invalid, pr()]);
    assert.equal((await readPrRequiredCi(input(attempt.executor))).status, 'list-unreadable');
    assert.equal(attempt.calls.length, 1);
  }
});

test('missing repository URL uses the configured gh host', async () => {
  const { executor, calls } = fakeExecutor([{ ...repo(), url: undefined }, pr(), ...noChecksResponses()]);
  assert.deepEqual(await readPrRequiredCi(input(executor)), { status: 'none-required' });
  assert.ok(calls.slice(2).every(call => call.args[0] !== '--hostname'));
});

test('buckets malformed JSON and transport errors without leaking their source', async () => {
  for (const responses of [['PRIVATE_JSON'], [new Error('PRIVATE_ERROR')], [repo(), 'PRIVATE_PR_JSON']]) {
    const { executor } = fakeExecutor(responses);
    const verdict = await readPrRequiredCi(input(executor));
    assert.equal(verdict.status, 'list-unreadable');
    assert.equal(JSON.stringify(verdict).includes('PRIVATE_'), false);
  }
});

test('target rejects missing names and invalid branches without reading CI', async () => {
  for (const changes of [{ nameWithOwner: null }, { nameWithOwner: 'acme/widget/extra' }, { branch: '-main' }]) {
    const { executor, calls } = fakeExecutor([]);
    const result = await readTargetRequiredCi({
      repoRoot: ROOT, headSha: HEAD, trunkSha: TRUNK, branch: 'main', nameWithOwner: `${OWNER}/${NAME}`,
      url: URL, executor, ...changes,
    });
    assert.equal(result.status, 'list-unreadable');
    assert.equal(calls.length, 0);
  }
});

test('target reads required CI once through the executor wrapper', async () => {
  const { executor, calls } = fakeExecutor(noChecksResponses());
  assert.deepEqual(await readTargetRequiredCi({
    repoRoot: ROOT, headSha: HEAD, trunkSha: TRUNK, branch: 'main', nameWithOwner: `${OWNER}/${NAME}`,
    url: URL, executor,
  }), { status: 'none-required' });
  assert.equal(calls.length, 2);
  assert.ok(calls.every(call => call.args[0] === '--hostname' && call.args[1] === 'github.com'));
});
