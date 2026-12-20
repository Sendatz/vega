import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test, { after, before, describe } from 'node:test';
import type { VerdictRecord, WorkItem } from './types.js';
import { currentFeatureReview } from './cli-feature-current.js';
import { initCommittedGitRepo } from './cli-test-runner.test.fixture.js';
import { tryCommitAllLooseSync, tryExecGitSyncInProcess } from './core/git.js';
import { withAmbientEnv } from './core/signing-env.js';

const isolatedGitEnv: NodeJS.ProcessEnv = {
  PATH: `${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};

const cache = join(homedir(), '.cache', 'svega', 'h02-current-review');
const head = '0123456789abcdef0123456789abcdef01234567';
const prNumber = 42;
const env = {
  SVEGA_PR_NUMBER: String(prNumber),
  SVEGA_PR_HEAD_SHA: head,
  SVEGA_VERIFIER_SIGNING_KEY: 'synthetic signing key',
  SVEGA_AUTHORIZED_VERIFIERS: 'Reviewer,Auditor',
};
let sharedRepoRoot = '';
let gitHead = '';

const reviewCurrent = (arg: Parameters<typeof currentFeatureReview>[0]) =>
  withAmbientEnv(isolatedGitEnv, () => currentFeatureReview(arg));

describe('cli feature current', () => {
before(() => {
  mkdirSync(cache, { recursive: true });
  sharedRepoRoot = mkdtempSync(join(cache, 'shared-fixture-'));
  initCommittedGitRepo(sharedRepoRoot, { 'source.txt': 'fixture\n' }, 'fixture');
  gitHead = readFileSync(join(sharedRepoRoot, '.git', 'refs', 'heads', 'main'), 'utf8').trim();
});

after(() => {
  if (sharedRepoRoot !== '') rmSync(sharedRepoRoot, { recursive: true, force: true });
});

async function makeMutableRepo(t: test.TestContext): Promise<{ readonly repoRoot: string; readonly headSha: string }> {
  await mkdir(cache, { recursive: true });
  const localRoot = await mkdtemp(join(cache, 'fixture-'));
  t.after(() => rm(localRoot, { recursive: true, force: true }));
  initCommittedGitRepo(localRoot, { 'source.txt': 'fixture\n' }, 'fixture');
  const headSha = readFileSync(join(localRoot, '.git', 'refs', 'heads', 'main'), 'utf8').trim();
  return { repoRoot: localRoot, headSha };
}

function record(overrides: Partial<VerdictRecord> = {}): VerdictRecord {
  return {
    prRef: String(prNumber), headSha: gitHead, baseSha: 'base', patchId: 'patch', ownerId: 'Owner',
    verifierId: 'Reviewer', decision: 'pass', summary: 'reviewed', liveEvidence: [], gateSummary: 'passed',
    gateLoosening: [], recordedAt: '2026-01-01T00:00:00.000Z', ...overrides,
  };
}

function item(overrides: Partial<WorkItem> & Pick<WorkItem, 'id' | 'pr' | 'rebases' | 'kind'>): WorkItem {
  return {
    id: overrides.id, title: 'fixture', kind: overrides.kind, stage: 'created', ownerId: 'Owner',
    binding: { ownership: 'external', worktreeRoot: sharedRepoRoot, branch: 'fixture', baseRef: 'main', baseSha: 'base' },
    rebases: overrides.rebases, failedVerdicts: 0, reproAttempts: 0, createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z', history: [], ...(overrides.pr === undefined ? {} : { pr: overrides.pr }),
  };
}

function input(overrides: Partial<Parameters<typeof currentFeatureReview>[0]> = {}): Parameters<typeof currentFeatureReview>[0] {
  return {
    repoRoot: sharedRepoRoot, env: { ...env, SVEGA_PR_HEAD_SHA: gitHead }, prNumber, caller: 'Reviewer', headSha: gitHead,
    records: [record()], items: [], ...overrides,
  };
}

test('binds a clean current checkout to the unique candidate and scopes metadata to its PR', async () => {
  const unrelated = item({ id: 'other', pr: 99, rebases: 8, kind: 'bug' });
  const currentBug = item({ id: 'bug', pr: prNumber, rebases: 2, kind: 'bug' });
  const result = await reviewCurrent(input({ items: [unrelated, currentBug] }));
  assert.equal(result.record.prRef, String(prNumber));
  assert.equal(result.bug, true);
  assert.equal(result.rebasedCount, 2);
  assert.equal(JSON.stringify(result).includes('synthetic signing key'), false);
});

test('counts same-PR items without verdicts and returns false for unrelated bugs', async () => {
  const result = await reviewCurrent(input({ items: [
    item({ id: 'without-verdict', pr: prNumber, rebases: 3, kind: 'change' }),
    item({ id: 'other-bug', pr: 99, rebases: 100, kind: 'bug' }),
  ] }));
  assert.equal(result.bug, false);
  assert.equal(result.rebasedCount, 3);
});

test('preserves linked work task identity when selecting a candidate', async () => {
  const linked = record({ prRef: 'work:task-id' });
  const linkedItem = { ...item({ id: 'task-id', pr: prNumber, rebases: 0, kind: 'change' }),
    verdict: { prRef: 'work:task-id', headSha: gitHead } } as WorkItem;
  const result = await reviewCurrent(input({ records: [linked], items: [linkedItem] }));
  assert.equal(result.record.prRef, 'work:task-id');
});

test('a current refusal wins over a pass and is rejected without fallback', async () => {
  await assert.rejects(reviewCurrent(input({ records: [record(), record({ prRef: '#42', decision: 'fail' })] })));
});

test('rejects ambiguous candidates', async () => {
  await assert.rejects(reviewCurrent(input({ records: [record(), record({ prRef: '#42' })] })));
});

test('rejects an old SHA even when it has the same tree', async (t) => {
  const { repoRoot, headSha: olderHead } = await makeMutableRepo(t);
  const current = withAmbientEnv(isolatedGitEnv, () =>
    tryCommitAllLooseSync(repoRoot, { message: 'same tree, newer commit', allowEmpty: true }));
  assert.ok(current !== undefined);
  await assert.rejects(reviewCurrent(input({
    repoRoot,
    records: [record({ headSha: olderHead })],
    headSha: current,
    env: { ...env, SVEGA_PR_HEAD_SHA: current },
  })));
});

test('rejects self review and reviewer roster mismatch', async () => {
  await assert.rejects(reviewCurrent(input({ records: [record({ ownerId: 'Reviewer' })] })));
  await assert.rejects(reviewCurrent(input({ env: { ...env, SVEGA_AUTHORIZED_VERIFIERS: 'Auditor' } })));
});

test('requires a nonempty exact caller and canonical PR identity', async () => {
  for (const caller of ['', ' ', ' Reviewer ']) await assert.rejects(reviewCurrent(input({ caller })));
  await assert.rejects(reviewCurrent(input({ prNumber: 43 })));
});

test('rejects negative and non-finite same-PR rebase counts', async () => {
  for (const rebases of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    await assert.rejects(reviewCurrent(input({ items: [item({ id: 'bad', pr: prNumber, rebases, kind: 'change' })] })));
  }
});

test('rejects tracked, staged, untracked, and staged deletion changes', async (t) => {
  const { repoRoot, headSha } = await makeMutableRepo(t);
  const localInput = () => input({
    repoRoot,
    headSha,
    records: [record({ headSha })],
    env: { ...env, SVEGA_PR_HEAD_SHA: headSha },
  });
  await writeFile(join(repoRoot, 'source.txt'), 'changed\n');
  await assert.rejects(reviewCurrent(localInput()));
  await writeFile(join(repoRoot, 'source.txt'), 'staged change\n');
  assert.notEqual(tryExecGitSyncInProcess(repoRoot, ['add', 'source.txt'], isolatedGitEnv), undefined);
  await assert.rejects(reviewCurrent(localInput()));
  await writeFile(join(repoRoot, 'source.txt'), 'fixture\n');
  assert.notEqual(tryExecGitSyncInProcess(repoRoot, ['add', '-A'], isolatedGitEnv), undefined);
  await writeFile(join(repoRoot, 'untracked.txt'), 'untracked\n');
  await assert.rejects(reviewCurrent(localInput()));
  await rm(join(repoRoot, 'untracked.txt'));
  await rm(join(repoRoot, 'source.txt'));
  assert.notEqual(tryExecGitSyncInProcess(repoRoot, ['add', '-A'], isolatedGitEnv), undefined);
  await assert.rejects(reviewCurrent(localInput()));
});

test('rejects a missing or unreadable repository root', async (t) => {
  const scratch = await mkdtemp(join(cache, 'missing-root-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  await assert.rejects(reviewCurrent(input({ repoRoot: join(scratch, 'missing') })));
  const notDirectory = join(scratch, 'not-directory');
  await writeFile(notDirectory, 'file');
  await assert.rejects(reviewCurrent(input({ repoRoot: notDirectory })));
});
});
