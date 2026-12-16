import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test, { afterEach, beforeEach } from 'node:test';
import type { VerdictRecord, WorkItem } from './types.js';
import { currentFeatureReview } from './cli-feature-current.js';

const cache = join(homedir(), '.cache', 'svega', 'h02-current-review');
const head = '0123456789abcdef0123456789abcdef01234567';
const prNumber = 42;
const env = {
  SVEGA_PR_NUMBER: String(prNumber),
  SVEGA_PR_HEAD_SHA: head,
  SVEGA_VERIFIER_SIGNING_KEY: 'synthetic signing key',
  SVEGA_AUTHORIZED_VERIFIERS: 'Reviewer,Auditor',
};
let repoRoot = '';
let gitHead = '';

beforeEach(async () => {
  await mkdir(cache, { recursive: true });
  repoRoot = await mkdtemp(join(cache, 'fixture-'));
  execFileSync('git', ['init', '-q'], { cwd: repoRoot });
  execFileSync('git', ['config', 'user.email', 'fixture@example.invalid'], { cwd: repoRoot });
  execFileSync('git', ['config', 'user.name', 'Fixture'], { cwd: repoRoot });
  await writeFile(join(repoRoot, 'source.txt'), 'fixture\n');
  execFileSync('git', ['add', 'source.txt'], { cwd: repoRoot });
  execFileSync('git', ['commit', '-qm', 'fixture'], { cwd: repoRoot });
  gitHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
});

afterEach(async () => {
  if (repoRoot !== '') await rm(repoRoot, { recursive: true, force: true });
});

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
    binding: { ownership: 'external', worktreeRoot: repoRoot, branch: 'fixture', baseRef: 'main', baseSha: 'base' },
    rebases: overrides.rebases, failedVerdicts: 0, reproAttempts: 0, createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z', history: [], ...(overrides.pr === undefined ? {} : { pr: overrides.pr }),
  };
}

function input(overrides: Partial<Parameters<typeof currentFeatureReview>[0]> = {}): Parameters<typeof currentFeatureReview>[0] {
  return {
    repoRoot, env: { ...env, SVEGA_PR_HEAD_SHA: gitHead }, prNumber, caller: 'Reviewer', headSha: gitHead,
    records: [record()], items: [], ...overrides,
  };
}

test('binds a clean current checkout to the unique candidate and scopes metadata to its PR', async () => {
  const unrelated = item({ id: 'other', pr: 99, rebases: 8, kind: 'bug' });
  const currentBug = item({ id: 'bug', pr: prNumber, rebases: 2, kind: 'bug' });
  const result = await currentFeatureReview(input({ items: [unrelated, currentBug] }));
  assert.equal(result.record.prRef, String(prNumber));
  assert.equal(result.bug, true);
  assert.equal(result.rebasedCount, 2);
  assert.equal(JSON.stringify(result).includes('synthetic signing key'), false);
});

test('counts same-PR items without verdicts and returns false for unrelated bugs', async () => {
  const result = await currentFeatureReview(input({ items: [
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
  const result = await currentFeatureReview(input({ records: [linked], items: [linkedItem] }));
  assert.equal(result.record.prRef, 'work:task-id');
});

test('a current refusal wins over a pass and is rejected without fallback', async () => {
  await assert.rejects(currentFeatureReview(input({ records: [record(), record({ prRef: '#42', decision: 'fail' })] })));
});

test('rejects ambiguous candidates', async () => {
  await assert.rejects(currentFeatureReview(input({ records: [record(), record({ prRef: '#42' })] })));
});

test('rejects an old SHA even when it has the same tree', async () => {
  execFileSync('git', ['commit', '--allow-empty', '-qm', 'same tree, newer commit'], { cwd: repoRoot });
  const current = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
  await assert.rejects(currentFeatureReview(input({
    records: [record({ headSha: gitHead })], headSha: current,
    env: { ...env, SVEGA_PR_HEAD_SHA: current },
  })));
});

test('rejects self review and reviewer roster mismatch', async () => {
  await assert.rejects(currentFeatureReview(input({ records: [record({ ownerId: 'Reviewer' })] })));
  await assert.rejects(currentFeatureReview(input({ env: { ...env, SVEGA_AUTHORIZED_VERIFIERS: 'Auditor' } })));
});

test('requires a nonempty exact caller and canonical PR identity', async () => {
  for (const caller of ['', ' ', ' Reviewer ']) await assert.rejects(currentFeatureReview(input({ caller })));
  await assert.rejects(currentFeatureReview(input({ prNumber: 43 })));
});

test('rejects negative and non-finite same-PR rebase counts', async () => {
  for (const rebases of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    await assert.rejects(currentFeatureReview(input({ items: [item({ id: 'bad', pr: prNumber, rebases, kind: 'change' })] })));
  }
});

test('rejects tracked, staged, untracked, and staged deletion changes', async () => {
  await writeFile(join(repoRoot, 'source.txt'), 'changed\n');
  await assert.rejects(currentFeatureReview(input()));
  await writeFile(join(repoRoot, 'source.txt'), 'staged change\n');
  execFileSync('git', ['add', 'source.txt'], { cwd: repoRoot });
  await assert.rejects(currentFeatureReview(input()));
  execFileSync('git', ['reset', '--hard', '-q', 'HEAD'], { cwd: repoRoot });
  await writeFile(join(repoRoot, 'untracked.txt'), 'untracked\n');
  await assert.rejects(currentFeatureReview(input()));
  await rm(join(repoRoot, 'untracked.txt'));
  execFileSync('git', ['rm', '-q', 'source.txt'], { cwd: repoRoot });
  await assert.rejects(currentFeatureReview(input()));
});

test('rejects a missing or unreadable repository root', async () => {
  await assert.rejects(currentFeatureReview(input({ repoRoot: join(repoRoot, 'missing') })));
  const notDirectory = join(repoRoot, 'not-directory');
  await writeFile(notDirectory, 'file');
  await assert.rejects(currentFeatureReview(input({ repoRoot: notDirectory })));
});
