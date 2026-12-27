import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { PolicyPackManifest, VerdictRecord, WorkItem } from '../types.js';
import { detectLandingCommands } from './guard-engine.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from './git-operations.test.fixture.js';
import { evaluateLandingGuard } from './landing-guard.js';
import { formatPolicyExplainText, mergePolicyPacks, validatePolicyPack } from './policy-pack.js';
import { computeDeltaFingerprint, computeGitPatchId, resolveCommit } from './verdict-ledger.js';

async function gitFixture(t: test.TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const root = await mkdtemp(join(tmpdir(), 'svega-landing-guard-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1' };
  const git = (...args: string[]) => {
    const fast = tryExecGitSyncInProcess(root, args, gitEnv);
    if (fast !== undefined) return fast.trim();
    return execFileSync('git', args, { cwd: root, env: gitEnv, encoding: 'utf8' }).trim();
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.test');
  await writeFile(join(root, 'app.ts'), 'export const value = 1;\n');
  await writeFile(join(root, 'package-lock.json'), '{"lockfileVersion":3}\n');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  const mainSha = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', mainSha);
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  return { root, git, mainSha };
}

function makeRule(overrides: Partial<{ enabled: boolean; enforce: 'default' | 'locked'; branches?: readonly string[] }> = {}) {
  return {
    enabled: overrides.enabled ?? true,
    enforce: overrides.enforce ?? ('locked' as const),
    ...(overrides.branches === undefined ? {} : { branches: overrides.branches }),
    origin: { packId: 'org-policy', scope: 'org' as const, source: 'file:///org' },
  };
}

function makeWorkItem(overrides: Partial<Extract<WorkItem, { stage: 'checks-passed' }>> & { id?: string; pr?: number; rebases?: number; branch?: string; baseRef?: string; baseSha?: string } = {}): WorkItem {
  const now = '2026-12-08T00:00:00.000Z';
  return {
    id: overrides.id ?? 'task-3',
    title: 'Fix retry',
    kind: 'change',
    ownerId: 'builder-1',
    stage: 'checks-passed',
    binding: {
      ownership: 'external',
      worktreeRoot: '/tmp/wt',
      branch: overrides.branch ?? 'feat/retry',
      baseRef: overrides.baseRef ?? 'origin/main',
      baseSha: overrides.baseSha ?? 'a'.repeat(40),
    },
    ...(overrides.pr === undefined ? {} : { pr: overrides.pr }),
    rebases: overrides.rebases ?? 0,
    failedVerdicts: 0,
    reproAttempts: 0,
    createdAt: now,
    updatedAt: now,
    history: [],
    gate: {
      headSha: 'b'.repeat(40),
      treeSha: 'c'.repeat(40),
      baseSha: 'a'.repeat(40),
      policyHash: 'policy-hash-1',
      summary: 'pass',
      checks: [{ tool: 'tsc', status: 'pass' }],
      ranAt: now,
    },
  };
}

async function makeVerdict(
  root: string,
  baseRef: string,
  headRef: string,
  overrides: Partial<VerdictRecord> = {},
): Promise<VerdictRecord> {
  const [baseSha, headSha, patchId, deltaFingerprint] = await Promise.all([
    resolveCommit(root, baseRef),
    resolveCommit(root, headRef),
    computeGitPatchId(root, baseRef, headRef),
    computeDeltaFingerprint(root, baseRef, headRef),
  ]);
  return {
    prRef: '41',
    baseSha,
    headSha,
    patchId,
    deltaFingerprint,
    policyHash: 'policy-hash-1',
    ownerId: 'builder-1',
    verifierId: 'verifier-1',
    decision: 'pass',
    summary: 'Verified end to end',
    liveEvidence: ['npm test passed'],
    gateSummary: 'pass',
    gateLoosening: [],
    recordedAt: '2026-12-08T00:00:00.000Z',
    ...overrides,
  };
}

test('policy pack validates requirePassingReview and prerelease alias, enforces locked org precedence, and formats explain output', () => {
  const v010Pack: PolicyPackManifest = { version: 1, id: 'legacy', name: 'Legacy', scope: 'team' };
  const legacyResolved = mergePolicyPacks([{ manifest: validatePolicyPack(v010Pack), source: 'legacy' }]);
  assert.equal(legacyResolved.landing, undefined);

  const valid = validatePolicyPack({
    version: 1,
    id: 'org-guard',
    name: 'Org Guard',
    scope: 'org',
    guard: { requirePassingReview: { enabled: true } },
  });
  assert.equal(valid.guard?.requirePassingReview?.enabled, true);

  const fromAlias = validatePolicyPack({
    version: 1,
    id: 'org-guard-alias',
    name: 'Org Guard Alias',
    scope: 'org',
    guard: { requireLandingVerdict: { enabled: true, branches: ['main'] } },
  });
  assert.deepEqual(fromAlias.guard?.requirePassingReview, { enabled: true, branches: ['main'] });
  assert.equal('requireLandingVerdict' in (fromAlias.guard ?? {}), false);

  assert.throws(
    () => validatePolicyPack({
      version: 1, id: 'conflict', name: 'Conflict', scope: 'org',
      guard: {
        requirePassingReview: { enabled: true },
        requireLandingVerdict: { enabled: false },
      },
    }),
    /pack\.guard\.requirePassingReview.*pack\.guard\.requireLandingVerdict/,
  );

  assert.throws(
    () => validatePolicyPack({
      version: 1, id: 'bad', name: 'Bad', scope: 'org',
      guard: { requirePassingReview: { enabled: true, branches: [] } },
    }),
    /pack\.guard\.requirePassingReview\.branches/,
  );
  assert.throws(
    () => validatePolicyPack({
      version: 1, id: 'bad', name: 'Bad', scope: 'org',
      guard: { requirePassingReview: { enabled: true, enforce: 'strict' } },
    }),
    /pack\.guard\.requirePassingReview\.enforce/,
  );
  assert.throws(
    () => validatePolicyPack({
      version: 1, id: 'bad-alias', name: 'Bad Alias', scope: 'org',
      guard: { requireLandingVerdict: { enabled: true, branches: [] } },
    }),
    /pack\.guard\.requireLandingVerdict\.branches/,
  );

  const orgOn: PolicyPackManifest = {
    version: 1, id: 'org-policy', name: 'Org Policy', scope: 'org',
    guard: { requirePassingReview: { enabled: true, enforce: 'locked', branches: ['main', 'release/*'] } },
  };
  const projectOff: PolicyPackManifest = {
    version: 1, id: 'proj-policy', name: 'Proj Policy', scope: 'project',
    guard: { requirePassingReview: { enabled: false } },
  };
  const resolvedOn = mergePolicyPacks([
    { manifest: orgOn, source: 'org' },
    { manifest: projectOff, source: 'project' },
  ]);
  assert.equal(resolvedOn.landing?.enabled, true);
  assert.equal(resolvedOn.landing?.enforce, 'locked');
  assert.equal(resolvedOn.landing?.origin.packId, 'org-policy');
  assert.ok(resolvedOn.lockedRuleIds.includes('landing/required'));
  assert.match(formatPolicyExplainText(resolvedOn), /Protected branch review: required on main, release\/\* \(org\/org-policy, locked\)/);

  const orgOff: PolicyPackManifest = {
    version: 1, id: 'org-off', name: 'Org Off', scope: 'org',
    guard: { requirePassingReview: { enabled: false, enforce: 'locked' } },
  };
  const projectOn: PolicyPackManifest = {
    version: 1, id: 'proj-on', name: 'Proj On', scope: 'project',
    guard: { requirePassingReview: { enabled: true } },
  };
  const resolvedOff = mergePolicyPacks([
    { manifest: orgOff, source: 'org' },
    { manifest: projectOn, source: 'project' },
  ]);
  assert.equal(resolvedOff.landing?.enabled, false);
  assert.equal(resolvedOff.landing?.origin.packId, 'org-off');
  assert.match(formatPolicyExplainText(resolvedOff), /Protected branch review: disabled \(org\/org-off, locked\)/);
});

test('detectLandingCommands covers every command form, wrapper, chain, and safe non-landing command', () => {
  assert.deepEqual(detectLandingCommands('gh pr merge 41'), [
    { kind: 'pr-merge', selector: { type: 'number', number: 41 } },
  ]);
  assert.deepEqual(detectLandingCommands('gh pr merge #41 --squash --delete-branch'), [
    { kind: 'pr-merge', selector: { type: 'number', number: 41 } },
  ]);
  assert.deepEqual(detectLandingCommands('gh pr merge https://github.com/acme/api/pull/41'), [
    { kind: 'pr-merge', selector: { type: 'number', number: 41 }, repo: 'acme/api' },
  ]);
  assert.deepEqual(detectLandingCommands('gh pr merge feature-x --auto'), [
    { kind: 'pr-merge', selector: { type: 'branch', branch: 'feature-x' } },
  ]);
  assert.deepEqual(detectLandingCommands('gh pr merge --squash'), [
    { kind: 'pr-merge', selector: { type: 'current' } },
  ]);
  assert.deepEqual(detectLandingCommands('gh -R acme/api pr merge 41'), [
    { kind: 'pr-merge', selector: { type: 'number', number: 41 }, repo: 'acme/api' },
  ]);
  assert.deepEqual(detectLandingCommands('gh pr merge 41 --repo acme/api'), [
    { kind: 'pr-merge', selector: { type: 'number', number: 41 }, repo: 'acme/api' },
  ]);
  assert.deepEqual(detectLandingCommands('gh api repos/acme/api/pulls/41/merge -X PUT'), [
    { kind: 'pr-merge', selector: { type: 'number', number: 41 }, repo: 'acme/api' },
  ]);
  assert.deepEqual(detectLandingCommands('gh api --method PUT /repos/acme/api/pulls/41/merge'), [
    { kind: 'pr-merge', selector: { type: 'number', number: 41 }, repo: 'acme/api' },
  ]);
  assert.deepEqual(detectLandingCommands('gh api repos/acme/api/pulls/41/merge'), []);
  assert.deepEqual(detectLandingCommands('gh pr view 41'), []);
  assert.deepEqual(detectLandingCommands('gh pr create --title test'), []);
  assert.deepEqual(detectLandingCommands('gh pr merge --help'), []);

  assert.deepEqual(detectLandingCommands('git push origin main'), [
    { kind: 'push', remote: 'origin', targets: [{ source: 'main', destination: 'main', delete: false }], everyBranch: false, usesUpstream: false },
  ]);
  assert.deepEqual(detectLandingCommands('git push origin HEAD:main'), [
    { kind: 'push', remote: 'origin', targets: [{ source: 'HEAD', destination: 'main', delete: false }], everyBranch: false, usesUpstream: false },
  ]);
  assert.deepEqual(detectLandingCommands('git push origin x:refs/heads/main'), [
    { kind: 'push', remote: 'origin', targets: [{ source: 'x', destination: 'main', delete: false }], everyBranch: false, usesUpstream: false },
  ]);
  assert.deepEqual(detectLandingCommands('git push origin +HEAD:main'), [
    { kind: 'push', remote: 'origin', targets: [{ source: 'HEAD', destination: 'main', delete: false }], everyBranch: false, usesUpstream: false },
  ]);
  assert.deepEqual(detectLandingCommands('git push origin :main'), [
    { kind: 'push', remote: 'origin', targets: [{ destination: 'main', delete: true }], everyBranch: false, usesUpstream: false },
  ]);
  assert.deepEqual(detectLandingCommands('git push --delete origin main'), [
    { kind: 'push', remote: 'origin', targets: [{ destination: 'main', delete: true }], everyBranch: false, usesUpstream: false },
  ]);
  assert.deepEqual(detectLandingCommands('git push'), [
    { kind: 'push', targets: [], everyBranch: false, usesUpstream: true },
  ]);
  assert.deepEqual(detectLandingCommands('git push origin'), [
    { kind: 'push', remote: 'origin', targets: [], everyBranch: false, usesUpstream: true },
  ]);
  assert.deepEqual(detectLandingCommands('git push --all'), [
    { kind: 'push', targets: [], everyBranch: true, usesUpstream: false },
  ]);
  assert.deepEqual(detectLandingCommands('git push --mirror origin'), [
    { kind: 'push', remote: 'origin', targets: [], everyBranch: true, usesUpstream: false },
  ]);
  assert.deepEqual(detectLandingCommands('git push origin v1.2.0'), []);
  assert.deepEqual(detectLandingCommands('git push --tags'), []);
  assert.deepEqual(detectLandingCommands('git push origin HEAD:refs/tags/v1.2.0'), []);
  assert.deepEqual(detectLandingCommands('git push origin tag release-1'), []);
  assert.deepEqual(detectLandingCommands('git -C ../other push origin main'), [
    { kind: 'push', remote: 'origin', targets: [{ source: 'main', destination: 'main', delete: false }], everyBranch: false, usesUpstream: false, gitDir: '../other' },
  ]);
  assert.deepEqual(detectLandingCommands('git push --dry-run origin main'), []);
  assert.deepEqual(detectLandingCommands('git push -n origin main'), []);
  assert.deepEqual(detectLandingCommands('git push --dry-run --no-dry-run origin main'), [
    { kind: 'push', remote: 'origin', targets: [{ source: 'main', destination: 'main', delete: false }], everyBranch: false, usesUpstream: false },
  ]);
  assert.deepEqual(detectLandingCommands('git push -n --no-dry-run origin main'), [
    { kind: 'push', remote: 'origin', targets: [{ source: 'main', destination: 'main', delete: false }], everyBranch: false, usesUpstream: false },
  ]);
  assert.deepEqual(detectLandingCommands('git push -onone origin main'), [
    { kind: 'push', remote: 'origin', targets: [{ source: 'main', destination: 'main', delete: false }], everyBranch: false, usesUpstream: false },
  ]);
  assert.deepEqual(detectLandingCommands('git push -ohello origin main'), [
    { kind: 'push', remote: 'origin', targets: [{ source: 'main', destination: 'main', delete: false }], everyBranch: false, usesUpstream: false },
  ]);
  assert.deepEqual(detectLandingCommands('git push -fohello origin main'), [
    { kind: 'push', remote: 'origin', targets: [{ source: 'main', destination: 'main', delete: false }], everyBranch: false, usesUpstream: false },
  ]);
  assert.deepEqual(detectLandingCommands('gh api https://api.github.com/repos/acme/repo/pulls/42/merge -X PUT'), [
    { kind: 'pr-merge', selector: { type: 'number', number: 42 }, repo: 'acme/repo' },
  ]);
  assert.deepEqual(detectLandingCommands('gh api https://ghe.example.com/api/v3/repos/acme/repo/pulls/42/merge/ -X PUT'), [
    { kind: 'pr-merge', selector: { type: 'number', number: 42 }, repo: 'acme/repo' },
  ]);
  assert.deepEqual(detectLandingCommands('gh api /repos/acme/repo/pulls/42/merge/ -X PUT'), [
    { kind: 'pr-merge', selector: { type: 'number', number: 42 }, repo: 'acme/repo' },
  ]);

  assert.deepEqual(detectLandingCommands('sudo gh pr merge 41'), [
    { kind: 'pr-merge', selector: { type: 'number', number: 41 } },
  ]);
  assert.deepEqual(detectLandingCommands('sh -c "gh pr merge 41"'), [
    { kind: 'pr-merge', selector: { type: 'number', number: 41 } },
  ]);
  assert.deepEqual(detectLandingCommands('git fetch && gh pr merge 41'), [
    { kind: 'pr-merge', selector: { type: 'number', number: 41 } },
  ]);
  assert.deepEqual(detectLandingCommands('svega work land w3 --merge'), []);
});

test('evaluateLandingGuard handles every pr-merge action, push cases, and fail-closed boundaries', async (t) => {
  const { root, git } = await gitFixture(t);
  git('checkout', '-q', '-b', 'feat/retry');
  await writeFile(join(root, 'feature.ts'), 'export const retry = true;\n');
  git('add', 'feature.ts');
  git('commit', '-q', '-m', 'add retry');
  const featureSha = git('rev-parse', 'HEAD');

  const rule = makeRule();
  const resolvePr = async () => ({ number: 41, headBranch: 'feat/retry', baseBranch: 'main', headSha: featureSha });

  const otherRepo = await evaluateLandingGuard({
    intent: { kind: 'pr-merge', selector: { type: 'number', number: 41 }, repo: 'other/repo' },
    repoRoot: root, repoSlug: 'acme/app', rule, ledger: [], workItems: [], policyHash: 'policy-hash-1',
    resolvePullRequest: async () => undefined, deadlineMs: 5_000,
  });
  assert.equal(otherRepo.action, 'allow');

  for (const sameRepoSpec of ['github.com/acme/app', 'https://github.com/acme/app/', 'https://github.com/acme/app.git']) {
    const sameRepoBlocked = await evaluateLandingGuard({
      intent: { kind: 'pr-merge', selector: { type: 'number', number: 41 }, repo: sameRepoSpec },
      repoRoot: root, repoSlug: 'acme/app', rule, ledger: [], workItems: [], policyHash: 'policy-hash-1',
      resolvePullRequest: resolvePr, deadlineMs: 5_000,
    });
    assert.equal(sameRepoBlocked.action, 'block', `expected block for -R ${sameRepoSpec}`);
  }

  const unresolved = await evaluateLandingGuard({
    intent: { kind: 'pr-merge', selector: { type: 'number', number: 41 } },
    repoRoot: root, rule, ledger: [], workItems: [], policyHash: 'policy-hash-1',
    resolvePullRequest: async () => undefined, deadlineMs: 5_000,
  });
  assert.equal(unresolved.action, 'block');
  assert.match(unresolved.reason, /Could not identify the pull request/);

  const stacked = await evaluateLandingGuard({
    intent: { kind: 'pr-merge', selector: { type: 'number', number: 41 } },
    repoRoot: root, rule, ledger: [], workItems: [], policyHash: 'policy-hash-1',
    resolvePullRequest: async () => ({ number: 41, headBranch: 'feat/retry', baseBranch: 'feat/base', headSha: featureSha }),
    deadlineMs: 5_000,
  });
  assert.equal(stacked.action, 'allow');

  const staleHead = await evaluateLandingGuard({
    intent: { kind: 'pr-merge', selector: { type: 'number', number: 41 } },
    repoRoot: root, rule, ledger: [], workItems: [], policyHash: 'policy-hash-1',
    resolvePullRequest: async () => ({ number: 41, headBranch: 'feat/retry', baseBranch: 'main', headSha: 'f'.repeat(40) }),
    deadlineMs: 5_000,
  });
  assert.equal(staleHead.action, 'block');
  assert.match(staleHead.reason, /git fetch/);

  const noVerdictNoWork = await evaluateLandingGuard({
    intent: { kind: 'pr-merge', selector: { type: 'number', number: 41 } },
    repoRoot: root, rule, ledger: [], workItems: [], policyHash: 'policy-hash-1',
    resolvePullRequest: resolvePr, deadlineMs: 5_000,
  });
  assert.equal(noVerdictNoWork.action, 'block');
  assert.equal(noVerdictNoWork.ruleId, 'landing/required');
  assert.match(noVerdictNoWork.reason, /PR #41 has no independent passing review/);
  assert.equal(noVerdictNoWork.suggestedCommand, 'svega pr check-merge --pr 41');

  const workItem = makeWorkItem({ id: 'w3', pr: 41, branch: 'feat/retry' });
  const noVerdictWithWork = await evaluateLandingGuard({
    intent: { kind: 'pr-merge', selector: { type: 'number', number: 41 } },
    repoRoot: root, rule, ledger: [], workItems: [workItem], policyHash: 'policy-hash-1',
    resolvePullRequest: async () => undefined, deadlineMs: 5_000,
  });
  assert.equal(noVerdictWithWork.action, 'block');
  assert.equal(noVerdictWithWork.suggestedCommand, 'svega task check-merge task-3');

  const validVerdict = await makeVerdict(root, 'refs/remotes/origin/main', 'refs/heads/feat/retry');
  const allowedPr = await evaluateLandingGuard({
    intent: { kind: 'pr-merge', selector: { type: 'number', number: 41 } },
    repoRoot: root, rule, ledger: [validVerdict], workItems: [workItem], policyHash: 'policy-hash-1',
    resolvePullRequest: resolvePr, deadlineMs: 5_000,
  });
  assert.equal(allowedPr.action, 'allow');

  const looseningVerdict = await makeVerdict(root, 'refs/remotes/origin/main', 'refs/heads/feat/retry', {
    gateLoosening: [{ kind: 'new-suppression', file: 'feature.ts', detail: 'Added @ts-ignore' }],
  });
  const unverifiedLoosening = await evaluateLandingGuard({
    intent: { kind: 'pr-merge', selector: { type: 'number', number: 41 } },
    repoRoot: root, rule, ledger: [looseningVerdict], workItems: [workItem], policyHash: 'policy-hash-1',
    resolvePullRequest: resolvePr, deadlineMs: 5_000,
  });
  assert.equal(unverifiedLoosening.action, 'block');
  assert.match(unverifiedLoosening.reason, /weakens checks/);
  assert.equal(unverifiedLoosening.suggestedCommand, 'svega pr approve-rule-change --pr 41');

  const pushFeature = await evaluateLandingGuard({
    intent: { kind: 'push', remote: 'origin', targets: [{ source: 'HEAD', destination: 'feat/retry', delete: false }], everyBranch: false, usesUpstream: false },
    repoRoot: root, rule, ledger: [], workItems: [], policyHash: 'policy-hash-1',
    resolvePullRequest: async () => undefined, deadlineMs: 5_000,
  });
  assert.equal(pushFeature.action, 'allow');

  const pushDelete = await evaluateLandingGuard({
    intent: { kind: 'push', remote: 'origin', targets: [{ destination: 'main', delete: true }], everyBranch: false, usesUpstream: false },
    repoRoot: root, rule, ledger: [], workItems: [], policyHash: 'policy-hash-1',
    resolvePullRequest: async () => undefined, deadlineMs: 5_000,
  });
  assert.equal(pushDelete.action, 'block');
  assert.match(pushDelete.reason, /Deleting main is a protected branch change/);

  const pushUnverified = await evaluateLandingGuard({
    intent: { kind: 'push', remote: 'origin', targets: [{ source: 'HEAD', destination: 'main', delete: false }], everyBranch: false, usesUpstream: false },
    repoRoot: root, rule, ledger: [], workItems: [workItem], policyHash: 'policy-hash-1',
    resolvePullRequest: async () => undefined, deadlineMs: 5_000,
  });
  assert.equal(pushUnverified.action, 'block');
  assert.match(pushUnverified.reason, /Pushing to main lands unverified commits/);
  assert.equal(pushUnverified.suggestedCommand, 'svega task check-merge task-3');

  const pushVerified = await evaluateLandingGuard({
    intent: { kind: 'push', remote: 'origin', targets: [{ source: 'HEAD', destination: 'main', delete: false }], everyBranch: false, usesUpstream: false },
    repoRoot: root, rule, ledger: [validVerdict], workItems: [workItem], policyHash: 'policy-hash-1',
    resolvePullRequest: async () => undefined, deadlineMs: 5_000,
  });
  assert.equal(pushVerified.action, 'allow');

  const thrownError = await evaluateLandingGuard({
    intent: { kind: 'pr-merge', selector: { type: 'number', number: 41 } },
    repoRoot: root, rule, ledger: [], workItems: [], policyHash: 'policy-hash-1',
    resolvePullRequest: async () => { throw new Error('gh crashed'); }, deadlineMs: 5_000,
  });
  assert.equal(thrownError.action, 'block');
  assert.match(thrownError.reason, /Could not verify review evidence: gh crashed/);

  const timedOutPromise = evaluateLandingGuard({
    intent: { kind: 'pr-merge', selector: { type: 'number', number: 41 } },
    repoRoot: root, rule, ledger: [], workItems: [], policyHash: 'policy-hash-1',
    resolvePullRequest: () => new Promise(() => undefined), deadlineMs: 50,
  });
  t.mock.timers.tick(50);
  const timedOut = await timedOutPromise;
  assert.equal(timedOut.action, 'block');
  assert.match(timedOut.reason, /Could not verify review evidence: Timed out/);
});

test('evaluateLandingGuard resolves a task remote default branch before matching landing rules', async (t) => {
  const { root, git, mainSha } = await gitFixture(t);
  git('checkout', '-q', '-b', 'feat/retry');
  await writeFile(join(root, 'feature.ts'), 'export const retry = true;\n');
  git('add', 'feature.ts');
  git('commit', '-q', '-m', 'add retry');
  const review = await makeVerdict(root, 'refs/remotes/origin/main', 'refs/heads/feat/retry');
  const remoteHead = 'refs/remotes/origin/HEAD';
  const evaluateBase = async (baseRef: string, rule = makeRule(), reviewed = true, budgetValid = true) => {
    let budgetCalls = 0;
    const verdict = await evaluateLandingGuard({
      intent: { kind: 'pr-merge', selector: { type: 'number', number: 41 } },
      repoRoot: root, rule, ledger: reviewed ? [review] : [],
      workItems: [makeWorkItem({ pr: 41, branch: 'feat/retry', baseRef })], policyHash: 'policy-hash-1',
      resolvePullRequest: async () => undefined, deadlineMs: 5_000,
      verifyTestBudget: async () => {
        budgetCalls += 1;
        return budgetValid ? { valid: true, receiptDigest: 'd'.repeat(64) } : { valid: false, reason: 'stale receipt' };
      },
    });
    return { outcome: [verdict.action, budgetCalls], reason: verdict.action === 'block' ? verdict.reason : '' };
  };

  for (const baseRef of ['refs/remotes/origin/main', remoteHead, 'origin/HEAD']) {
    assert.deepEqual((await evaluateBase(baseRef, makeRule(), false)).outcome, ['block', 0], baseRef);
    assert.deepEqual((await evaluateBase(baseRef, makeRule(), true, false)).outcome, ['block', 1], baseRef);
    assert.deepEqual((await evaluateBase(baseRef)).outcome, ['allow', 1], baseRef);
  }

  const releaseRule = makeRule({ branches: ['release/*'] });
  assert.deepEqual((await evaluateBase(remoteHead, releaseRule, false)).outcome, ['allow', 0]);
  git('update-ref', 'refs/remotes/origin/release/next', mainSha);
  git('symbolic-ref', remoteHead, 'refs/remotes/origin/release/next');
  assert.deepEqual((await evaluateBase(remoteHead, releaseRule, false)).outcome, ['block', 0]);
  assert.deepEqual((await evaluateBase(remoteHead, makeRule({ branches: ['main'] }), false)).outcome, ['allow', 0]);
  const slashed = await evaluateBase('refs/remotes/origin/feature/HEAD', makeRule({ branches: ['feature/HEAD'] }));
  assert.match(slashed.reason, /Could not resolve base branch feature\/HEAD/);

  git('update-ref', 'refs/remotes/upstream/main', mainSha);
  git('symbolic-ref', 'refs/remotes/origin/alias', 'refs/remotes/origin/main');
  const headFile = join(root, '.git', remoteHead);
  for (const target of [
    'refs/remotes/origin/gone', 'refs/remotes/origin/main~0', 'refs/remotes/origin/alias',
    'refs/remotes/upstream/main', 'refs/heads/main', remoteHead,
  ]) {
    await writeFile(headFile, `ref: ${target}\n`);
    const broken = await evaluateBase(remoteHead);
    assert.deepEqual(broken.outcome, ['block', 0], target);
    assert.match(broken.reason, /does not name one existing remote branch/, target);
  }
  await rm(headFile);
  assert.match((await evaluateBase(remoteHead)).reason, /does not name one existing remote branch/);

  git('symbolic-ref', remoteHead, 'refs/remotes/origin/main');
  git('update-ref', 'refs/heads/origin/HEAD', mainSha);
  assert.match((await evaluateBase('origin/HEAD')).reason, /origin\/HEAD is ambiguous/);
  assert.deepEqual((await evaluateBase(remoteHead)).outcome, ['allow', 1]);
});

test('evaluateLandingGuard checks budgets only for the review selected in either ledger order', async (t) => {
  const { root, git } = await gitFixture(t);
  git('checkout', '-q', '-b', 'feat/retry');
  await writeFile(join(root, 'feature.ts'), 'export const retry = true;\n');
  git('add', 'feature.ts');
  git('commit', '-q', '-m', 'add retry');
  const direct = await makeVerdict(root, 'refs/remotes/origin/main', 'refs/heads/feat/retry', { prRef: '42' });
  const { headSha, patchId, verifierId, recordedAt } = direct;
  const withdrawn: VerdictRecord = { ...direct, retired: true };
  const alias: VerdictRecord = { ...direct, prRef: '#42' };
  const linked: VerdictRecord = { ...direct, prRef: 'work:task-1' };
  const otherPr: VerdictRecord = { ...direct, prRef: '41' };
  const item = makeWorkItem({ id: 'task-1', pr: 42, branch: 'feat/retry' });
  assert.ok(item.stage === 'checks-passed');
  const task: WorkItem = {
    ...item, stage: 'review-passed',
    verdict: { prRef: 'work:task-1', headSha, patchId, verifierId, recordedAt, decision: 'pass' },
  };

  const cases: readonly {
    readonly name: string;
    readonly ledger: readonly VerdictRecord[];
    readonly workItems: readonly WorkItem[];
    readonly expected?: VerdictRecord;
  }[] = [
    { name: 'refusal under the other alias', ledger: [direct, { ...alias, decision: 'fail' }], workItems: [] },
    { name: 'live alias', ledger: [withdrawn, alias], workItems: [], expected: alias },
    { name: 'live task review', ledger: [withdrawn, linked], workItems: [task], expected: linked },
    { name: 'withdrawn review beside another PR', ledger: [withdrawn, otherPr], workItems: [] },
    { name: 'single unbound patch review', ledger: [otherPr], workItems: [], expected: otherPr },
  ];
  for (const { name, ledger, workItems, expected } of cases) {
    for (const [selector, records] of [
      [{ type: 'number', number: 42 }, ledger],
      [{ type: 'branch', branch: 'feat/retry' }, ledger.toReversed()],
    ] as const) {
      const budgetRecords: VerdictRecord[] = [];
      const verdict = await evaluateLandingGuard({
        intent: { kind: 'pr-merge', selector }, repoRoot: root, rule: makeRule(), ledger: records, workItems,
        policyHash: 'policy-hash-1', deadlineMs: 5_000,
        resolvePullRequest: async () => ({ number: 42, headBranch: 'feat/retry', baseBranch: 'main', headSha }),
        verifyTestBudget: async ({ record }) => {
          budgetRecords.push(record);
          return { valid: true, receiptDigest: 'd'.repeat(64) };
        },
      });
      assert.equal(verdict.action, expected === undefined ? 'block' : 'allow', `${name} by ${selector.type}`);
      assert.deepEqual(budgetRecords, expected === undefined ? [] : [expected], `${name} by ${selector.type}`);
    }
  }
});

test('evaluateLandingGuard reports rebase-required, hold-third-rebase, and check-merge-result on trunk drift', async (t) => {
  const { root, git } = await gitFixture(t);
  git('checkout', '-q', '-b', 'feat/overlap');
  await writeFile(join(root, 'app.ts'), 'export const value = 2;\n');
  git('add', 'app.ts');
  git('commit', '-q', '-m', 'change app');
  const headSha = git('rev-parse', 'HEAD');
  const verdict = await makeVerdict(root, 'refs/remotes/origin/main', 'refs/heads/feat/overlap');

  git('checkout', '-q', 'main');
  await writeFile(join(root, 'app.ts'), 'export const value = 99;\n');
  git('add', 'app.ts');
  git('commit', '-q', '-m', 'trunk change app');
  git('update-ref', 'refs/remotes/origin/main', git('rev-parse', 'HEAD'));

  const rule = makeRule();
  const resolvePr = async () => ({ number: 41, headBranch: 'feat/overlap', baseBranch: 'main', headSha });

  const rebaseReq = await evaluateLandingGuard({
    intent: { kind: 'pr-merge', selector: { type: 'number', number: 41 } },
    repoRoot: root, rule, ledger: [verdict], workItems: [makeWorkItem({ id: 'w3', pr: 41, branch: 'feat/overlap', rebases: 0 })],
    policyHash: 'policy-hash-1', resolvePullRequest: resolvePr, deadlineMs: 5_000,
  });
  assert.equal(rebaseReq.action, 'block');
  assert.match(rebaseReq.reason, /PR #41 is behind main/);

  const thirdRebase = await evaluateLandingGuard({
    intent: { kind: 'pr-merge', selector: { type: 'number', number: 41 } },
    repoRoot: root, rule, ledger: [verdict], workItems: [makeWorkItem({ id: 'w3', pr: 41, branch: 'feat/overlap', rebases: 2 })],
    policyHash: 'policy-hash-1', resolvePullRequest: resolvePr, deadlineMs: 5_000,
  });
  assert.equal(thirdRebase.action, 'block');
  assert.match(thirdRebase.reason, /rebased three times/);

  git('checkout', '-q', 'main');
  git('reset', '-q', '--hard', 'HEAD~1');
  git('update-ref', 'refs/remotes/origin/main', git('rev-parse', 'HEAD'));
  git('checkout', '-q', '-b', 'feat/lock');
  await writeFile(join(root, 'package-lock.json'), '{"lockfileVersion":3,"a":1}\n');
  git('add', 'package-lock.json');
  git('commit', '-q', '-m', 'pr lock');
  const lockHead = git('rev-parse', 'HEAD');
  const lockVerdict = await makeVerdict(root, 'refs/remotes/origin/main', 'refs/heads/feat/lock', { prRef: '42' });

  git('checkout', '-q', 'main');
  await writeFile(join(root, 'package-lock.json'), '{"lockfileVersion":3,"b":2}\n');
  git('add', 'package-lock.json');
  git('commit', '-q', '-m', 'trunk lock');
  git('update-ref', 'refs/remotes/origin/main', git('rev-parse', 'HEAD'));

  const checkMerge = await evaluateLandingGuard({
    intent: { kind: 'pr-merge', selector: { type: 'number', number: 42 } },
    repoRoot: root, rule, ledger: [lockVerdict], workItems: [], policyHash: 'policy-hash-1',
    resolvePullRequest: async () => ({ number: 42, headBranch: 'feat/lock', baseBranch: 'main', headSha: lockHead }),
    deadlineMs: 5_000,
  });
  assert.equal(checkMerge.action, 'block');
  assert.match(checkMerge.reason, /merges cleanly but the result differs/);
});
