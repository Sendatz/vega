import assert from 'node:assert/strict';

import { existsSync, readFileSync, writeFileSync } from 'node:fs';

import { join } from 'node:path';

import test from 'node:test';

import { defaultWorkStorePath } from './core/work.js';

import { envWithoutGh, makeFixture } from './work-cli.test.fixture.js';

import { lastNonEmptyLine, makeFakeGhDir } from './work-cli-ext.test.fixture.js';

test('checks 9, 10, 11, 13, 14, 15, 18, 19, 20, 21, 22: full bug lifecycle, stale gate, ledger, landing confirmation, offline status', async (t) => {
  const fx = makeFixture(t, { 'buggy.js': 'export const ok = false;\n' });
  const offlineEnv = envWithoutGh(fx.env, fx.root);

  const addSkipped = await fx.run(['work', 'add', 'Skipped repro bug', '--bug', '--owner', 'ana']);
  assert.equal(addSkipped.code, 0);
  const store0 = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  const wtSkipped = store0.items[0].binding.worktreeRoot;
  writeFileSync(join(wtSkipped, 'buggy.js'), 'export const ok = true;\n');
  fx.git(wtSkipped, 'add', '.');
  fx.git(wtSkipped, 'commit', '-m', 'edit without repro');

  const gateBlocked = await fx.run(['work', 'gate', 'task-1'], { env: offlineEnv });
  assert.notEqual(gateBlocked.code, 0);
  const statusSkipped = await fx.run(['work', 'status'], { env: offlineEnv });
  assert.equal(statusSkipped.code, 0);
  assert.match(statusSkipped.stdout, /task-1  Skipped repro bug/);
  assert.match(statusSkipped.stdout, /commits before base reproduction/);
  assert.match(statusSkipped.stdout, /Remote: unavailable/);
  assert.match(lastNonEmptyLine(statusSkipped.stdout), /^next: /);

  const stopSkipped = await fx.run(['work', 'stop', 'task-1', '--reason', 'not-reproduced']);
  assert.equal(stopSkipped.code, 0);
  assert.match(lastNonEmptyLine(stopSkipped.stdout), /^next: /);

  const addBug = await fx.run(['work', 'add', 'Real bug', '--bug', '--owner', 'ana', '--contract', 'ok is true']);
  assert.equal(addBug.code, 0);
  const repro = await fx.run([
    'work', 'repro', 'task-2', '--', process.execPath, '-e',
    "const fs = require('node:fs'); process.exit(fs.readFileSync('buggy.js', 'utf8').includes('true') ? 0 : 2);",
  ]);
  assert.equal(repro.code, 0, repro.stderr);

  const store2 = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  const wt2 = store2.items.find((i: { id: string }) => i.id === 'task-2').binding.worktreeRoot;

  writeFileSync(join(wt2, 'note.txt'), 'still broken\n');
  fx.git(wt2, 'add', '.');
  fx.git(wt2, 'commit', '-m', 'wip without fix');

  const offlineStatus = await fx.run(['work', 'status'], { env: offlineEnv });
  assert.equal(offlineStatus.code, 0);
  assert.match(offlineStatus.stdout, /task-2 Bug reproduced → In progress/);
  assert.match(offlineStatus.stdout, /Remote: unavailable/);

  const gateStillFails = await fx.run(['work', 'gate', 'task-2'], { env: offlineEnv });
  assert.equal(gateStillFails.code, 1);
  assert.match(lastNonEmptyLine(gateStillFails.stdout), /^next: /);
  const storeAfterFailGate = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  assert.equal(storeAfterFailGate.items.find((i: { id: string }) => i.id === 'task-2').stage, 'in-progress');

  writeFileSync(join(wt2, 'buggy.js'), 'export const ok = true;\n');
  fx.git(wt2, 'add', '.');
  fx.git(wt2, 'commit', '-m', 'fix buggy');
  const headSha = fx.git(wt2, 'rev-parse', 'HEAD');
  const treeSha = fx.git(wt2, 'rev-parse', 'HEAD^{tree}');

  const gatePass = await fx.run(['work', 'gate', 'task-2'], { env: offlineEnv });
  assert.equal(gatePass.code, 0, `${gatePass.stdout}\n${gatePass.stderr}`);
  assert.match(gatePass.stdout, /Independent reviewer instructions — paste into a fresh agent that is not ana:\n\nRead .+skills\/svega\/worker\.md before anything else\./);
  assert.ok(gatePass.stdout.includes('task-2  Real bug'));
  assert.ok(gatePass.stdout.includes(headSha));
  assert.ok(gatePass.stdout.includes('svega task record-review task-2 --pass '));
  assert.ok(gatePass.stdout.includes('svega task record-review task-2 --pass-with-notes '));
  assert.ok(gatePass.stdout.includes('svega task record-review task-2 --fail '));
  assert.match(lastNonEmptyLine(gatePass.stdout), /^next: svega task record-review task-2 --pass /);

  const storeGated = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  const t2Gated = storeGated.items.find((i: { id: string }) => i.id === 'task-2');
  assert.equal(t2Gated.stage, 'checks-passed');
  assert.equal(t2Gated.gate.treeSha, treeSha);
  assert.equal(t2Gated.gate.reproRerun.exitCode, 0);

  const nextJsonRes = await fx.run(['work', 'next', '--json'], { env: offlineEnv });
  assert.equal(nextJsonRes.code, 0);
  const nextItems = JSON.parse(nextJsonRes.stdout) as { id: string; title: string; actor: string; action: string; kickoff?: string }[];
  assert.equal(nextItems.length, 1);
  assert.equal(nextItems[0]?.id, 'task-2');
  assert.equal(nextItems[0]?.title, 'Real bug');
  assert.equal(nextItems[0]?.actor, 'verifier');
  assert.ok((nextItems[0]?.action ?? '').length > 0);
  assert.ok((nextItems[0]?.kickoff ?? '').startsWith('Read '));

  const nextTextRes = await fx.run(['work', 'next'], { env: offlineEnv });
  assert.equal(nextTextRes.code, 0);
  assert.match(nextTextRes.stdout, /task-2  Real bug \[Checks passed\]/);
  assert.match(lastNonEmptyLine(nextTextRes.stdout), /^next: /);

  const landOnGated = await fx.run(['work', 'land', 'task-2'], { env: offlineEnv });
  assert.notEqual(landOnGated.code, 0);
  assert.match(landOnGated.stderr, /svega task record-review/);

  const workJsonBeforeOwner = readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8');
  const ledgerPath = join(fx.stateDir(), 'verdicts.json');
  const ledgerBeforeOwner = existsSync(ledgerPath) ? readFileSync(ledgerPath, 'utf8') : null;
  const selfVerify = await fx.run(['work', 'verdict', 'task-2', '--pass', '--by', 'ana', '--evidence', 'ran it'], { env: offlineEnv });
  assert.notEqual(selfVerify.code, 0);
  assert.match(selfVerify.stderr, /Reviewer must differ from the owner/);
  assert.equal(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'), workJsonBeforeOwner);
  assert.equal(existsSync(ledgerPath) ? readFileSync(ledgerPath, 'utf8') : null, ledgerBeforeOwner);

  writeFileSync(join(wt2, 'extra.txt'), 'moved head\n');
  fx.git(wt2, 'add', '.');
  fx.git(wt2, 'commit', '-m', 'move head');
  const staleStatus = await fx.run(['work', 'status'], { env: offlineEnv });
  assert.equal(staleStatus.code, 0);
  assert.match(staleStatus.stdout, /task-2 Checks passed → In progress \(checks stale\)/);

  const reGate = await fx.run(['work', 'gate', 'task-2'], { env: offlineEnv });
  assert.equal(reGate.code, 0, reGate.stdout);
  const finalHeadSha = fx.git(wt2, 'rev-parse', 'HEAD');
  const trunkSha = fx.git(fx.repo, 'rev-parse', 'main');

  const verifyPass = await fx.run(['work', 'verdict', 'task-2', '--pass', '--by', 'ben', '--evidence', 'ran repro -> exit 0'], { env: offlineEnv });
  assert.equal(verifyPass.code, 0, verifyPass.stderr);
  assert.match(lastNonEmptyLine(verifyPass.stdout), /^next: /);

  const storeVerified = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  const t2Verified = storeVerified.items.find((i: { id: string }) => i.id === 'task-2');
  assert.equal(t2Verified.stage, 'review-passed');

  const plumbingCheck = await fx.run(['verdict', 'check', '--pr', 'work:task-2', '--json'], { cwd: wt2, env: offlineEnv });
  assert.equal(plumbingCheck.code, 0, plumbingCheck.stderr);
  assert.equal(JSON.parse(plumbingCheck.stdout).valid, true);
  const ledgerRecords = JSON.parse(readFileSync(ledgerPath, 'utf8')) as { prRef: string; patchId: string }[];
  assert.equal(ledgerRecords.find((r) => r.prRef === 'work:task-2')?.patchId, t2Verified.verdict.patchId);

  const openGhBin = makeFakeGhDir(fx.root, 'open-after-merge', 'svega/task-2', finalHeadSha, trunkSha);
  const openEnv = { ...fx.env, PATH: `${openGhBin}:${fx.env.PATH ?? ''}` };
  const landUnconfirmed = await fx.run(['work', 'land', 'task-2', '--merge'], { env: openEnv });
  assert.equal(landUnconfirmed.code, 1);
  assert.match(lastNonEmptyLine(landUnconfirmed.stdout), /^next: /);
  const storeStillVerified = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  assert.equal(storeStillVerified.items.find((i: { id: string }) => i.id === 'task-2').stage, 'review-passed');

  const mergedGhBin = makeFakeGhDir(fx.root, 'merged', 'svega/task-2', finalHeadSha, trunkSha);
  const mergedEnv = { ...fx.env, PATH: `${mergedGhBin}:${fx.env.PATH ?? ''}` };
  const landCheck = await fx.run(['work', 'land', 'task-2'], { env: mergedEnv });
  assert.equal(landCheck.code, 0, landCheck.stdout);
  assert.match(lastNonEmptyLine(landCheck.stdout), /^next: svega task merge task-2/);

  const landMerge = await fx.run(['work', 'land', 'task-2', '--merge'], { env: mergedEnv });
  assert.equal(landMerge.code, 0, `${landMerge.stdout}\n${landMerge.stderr}`);
  assert.match(lastNonEmptyLine(landMerge.stdout), /^next: /);

  const storeMerged = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  const t2Merged = storeMerged.items.find((i: { id: string }) => i.id === 'task-2');
  assert.equal(t2Merged.stage, 'merged');
  assert.equal(t2Merged.landing.prNumber, 42);
  assert.equal(t2Merged.landing.source, 'github');
  assert.equal(t2Merged.landing.mergeCommitSha, '9'.repeat(40));
});

test('checks 12, 16, 17: vacuous gate rejected, gate loosening requires countersign, 3rd fail stops item', async (t) => {
  const fx = makeFixture(t, {
    'notes.txt': 'hello\n',
    'app.js': 'export const value = 1;\n',
    '.github/workflows/ci.yml': 'name: ci\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n',
  });
  const offlineEnv = envWithoutGh(fx.env, fx.root);

  await fx.run(['work', 'add', 'Docs only', '--change', '--owner', 'ana']);
  const s1 = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  const wt1 = s1.items[0].binding.worktreeRoot;
  writeFileSync(join(wt1, 'notes.txt'), 'updated\n');
  fx.git(wt1, 'add', '.');
  fx.git(wt1, 'commit', '-m', 'update docs');

  const vacuousGate = await fx.run(['work', 'gate', 'task-1'], { env: offlineEnv });
  assert.equal(vacuousGate.code, 1);
  assert.match(vacuousGate.stdout, /Nothing exercised this change\./);

  await fx.run(['work', 'add', 'Weaken CI', '--change', '--owner', 'ana']);
  const appProbe = `require('node:test')('value is a positive integer', async () => {
    const { value } = await import('./app.js');
    require('node:assert/strict').ok(Number.isInteger(value) && value > 0);
  });`;
  const probe2 = await fx.run([
    'work', 'repro', 'task-2', '--accept-passing-base', '--', process.execPath, '-e', appProbe,
  ], { env: offlineEnv });
  assert.equal(probe2.code, 0, `${probe2.stdout}\n${probe2.stderr}`);
  const s2 = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  const wt2 = s2.items.find((i: { id: string }) => i.id === 'task-2').binding.worktreeRoot;
  writeFileSync(join(wt2, 'app.js'), 'export const value = 2;\n');
  writeFileSync(join(wt2, '.github/workflows/ci.yml'), 'name: ci\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo skipped\n');
  fx.git(wt2, 'add', '.');
  fx.git(wt2, 'commit', '-m', 'weaken ci');

  const g2 = await fx.run(['work', 'gate', 'task-2'], { env: offlineEnv });
  assert.equal(g2.code, 0, g2.stdout);

  const looseVerdict = await fx.run(['work', 'verdict', 'task-2', '--pass', '--by', 'ben', '--evidence', 'checked'], { env: offlineEnv });
  assert.notEqual(looseVerdict.code, 0);
  assert.match(looseVerdict.stderr, /svega pr approve-rule-change/);

  await fx.run(['work', 'add', 'Three strikes', '--change', '--owner', 'ana']);
  const probe3 = await fx.run([
    'work', 'repro', 'task-3', '--accept-passing-base', '--', process.execPath, '-e', appProbe,
  ], { env: offlineEnv });
  assert.equal(probe3.code, 0, `${probe3.stdout}\n${probe3.stderr}`);
  const s3 = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  const wt3 = s3.items.find((i: { id: string }) => i.id === 'task-3').binding.worktreeRoot;
  writeFileSync(join(wt3, 'app.js'), 'export const value = 3;\n');
  fx.git(wt3, 'add', '.');
  fx.git(wt3, 'commit', '-m', 'attempt');

  for (let attempt = 1; attempt <= 3; attempt++) {
    const g = await fx.run(['work', 'gate', 'task-3'], { env: offlineEnv });
    assert.equal(g.code, 0, g.stdout);
    const v = await fx.run(
      ['work', 'verdict', 'task-3', '--fail', '--by', 'ben', '--evidence', `fail ${attempt}`, '--summary', `issue ${attempt}`],
      { env: offlineEnv },
    );
    assert.equal(v.code, 0, v.stderr);
  }
  const sAfter3 = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  const t3 = sAfter3.items.find((i: { id: string }) => i.id === 'task-3');
  assert.equal(t3.stage, 'stopped');
  assert.equal(t3.stop.reason, 'retry-limit-reached');
});

test('checks 23 & 24: shared across worktrees with clean git status, and 20 parallel work adds', async (t) => {
  const fx = makeFixture(t);
  const offlineEnv = envWithoutGh(fx.env, fx.root);

  const peer = join(fx.root, 'peer-worktree');
  fx.git(fx.repo, 'worktree', 'add', '-b', 'peer-branch', peer, 'main');

  const addInMain = await fx.run(['work', 'add', 'Shared item', '--change', '--owner', 'ana'], { cwd: fx.repo, env: offlineEnv });
  assert.equal(addInMain.code, 0, addInMain.stderr);

  const statusInPeer = await fx.run(['work', 'status', '--json'], { cwd: peer, env: offlineEnv });
  assert.equal(statusInPeer.code, 0, statusInPeer.stderr);
  const peerData = JSON.parse(statusInPeer.stdout) as { items: { id: string; title: string }[] };
  assert.equal(peerData.items.some((i) => i.id === 'task-1' && i.title === 'Shared item'), true);

  assert.equal(fx.git(fx.repo, 'status', '--porcelain'), '');
  assert.equal(fx.git(peer, 'status', '--porcelain'), '');

  const parallelAdds = await Promise.all(
    Array.from({ length: 20 }, (_, index) =>
      fx.run(['work', 'add', `Parallel ${index + 1}`, '--change', '--owner', 'ana'], { cwd: fx.repo, env: offlineEnv }),
    ),
  );
  for (const res of parallelAdds) {
    assert.equal(res.code, 0, `parallel add failed: ${res.stderr}`);
  }
  const store = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8')) as {
    nextSeq: number;
    items: { id: string }[];
  };
  assert.equal(store.items.length, 21);
  assert.equal(new Set(store.items.map((i) => i.id)).size, 21);
  assert.equal(store.nextSeq, 22);
});

test('canonical task lifecycle: add, reproduce, run-checks, record-review, check-merge --stacked, merge --stacked refusal, merge, and offline merge', async (t) => {
  const fx = makeFixture(t, { 'search.js': 'export const empty = null;\n' });
  const offlineEnv = envWithoutGh(fx.env, fx.root);

  const add = await fx.run([
    'task', 'add', 'Fix empty search results', '--bug', '--expected-result', 'returns empty state', '--owner', 'implementer',
  ], { env: offlineEnv });
  assert.equal(add.code, 0, add.stderr);
  assert.match(add.stdout, /Created task-1  Fix empty search results \(bug\)/);
  assert.match(add.stdout, /Branch  svega\/task-1/);

  const repro = await fx.run([
    'task', 'reproduce', 'task-1', '--', process.execPath, '-e',
    "const fs = require('node:fs'); process.exit(fs.readFileSync('search.js', 'utf8').includes('[]') ? 0 : 1);",
  ], { env: offlineEnv });
  assert.equal(repro.code, 0, repro.stderr);
  assert.match(repro.stdout, /task-1  Fix empty search results · Bug reproduced/);

  const store1 = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  const wt = store1.items[0].binding.worktreeRoot as string;
  writeFileSync(join(wt, 'search.js'), 'export const empty = [];\n');
  fx.git(wt, 'add', '.');
  fx.git(wt, 'commit', '-m', 'fix empty search');
  const headSha = fx.git(wt, 'rev-parse', 'HEAD');
  const trunkSha = fx.git(fx.repo, 'rev-parse', 'main');

  const checks = await fx.run(['task', 'run-checks', 'task-1'], { env: offlineEnv });
  assert.equal(checks.code, 0, `${checks.stdout}\n${checks.stderr}`);
  assert.match(checks.stdout, /task-1  Fix empty search results · Checks passed/);

  const review = await fx.run([
    'task', 'record-review', 'task-1', '--pass-with-notes', '--by', 'reviewer',
    '--evidence', 'node check passed', '--summary', 'Verified empty array',
  ], { env: offlineEnv });
  assert.equal(review.code, 0, review.stderr);
  assert.match(review.stdout, /task-1  Fix empty search results · Independent review passed/);

  const mergedGhBin = makeFakeGhDir(fx.root, 'merged', 'svega/task-1', headSha, trunkSha);
  const ghEnv = { ...fx.env, PATH: `${mergedGhBin}:${fx.env.PATH ?? ''}` };

  const stackedPreview = await fx.run(['task', 'check-merge', 'task-1', '--stacked'], { env: ghEnv });
  assert.equal(stackedPreview.code, 0, `${stackedPreview.stdout}\n${stackedPreview.stderr}`);
  assert.match(stackedPreview.stdout, /Review valid for dependent PR/);
  assert.equal(existsSync(join(mergedGhBin, 'merged.flag')), false);

  const stackedMergeRefused = await fx.run(['task', 'merge', 'task-1', '--stacked'], { env: ghEnv });
  assert.equal(stackedMergeRefused.code, 1);
  assert.match(stackedMergeRefused.stderr, /svega task check-merge task-1 --stacked/);
  assert.equal(existsSync(join(mergedGhBin, 'merged.flag')), false);

  const fullPreview = await fx.run(['task', 'check-merge', 'task-1'], { env: ghEnv });
  assert.equal(fullPreview.code, 0, fullPreview.stdout);
  assert.match(lastNonEmptyLine(fullPreview.stdout), /^next: svega task merge task-1/);
  assert.equal(existsSync(join(mergedGhBin, 'merged.flag')), false);

  const merged = await fx.run(['task', 'merge', 'task-1'], { env: ghEnv });
  assert.equal(merged.code, 0, `${merged.stdout}\n${merged.stderr}`);
  assert.equal(existsSync(join(mergedGhBin, 'merged.flag')), true);

  const add2 = await fx.run(['task', 'add', 'Offline change', '--change', '--owner', 'implementer'], { env: offlineEnv });
  assert.equal(add2.code, 0, add2.stderr);
  const probe2 = await fx.run([
    'task', 'reproduce', 'task-2', '--accept-passing-base', '--', process.execPath, '-e',
    `require('node:test')('empty is null or an empty array', async () => {
      const { empty } = await import('./search.js');
      require('node:assert/strict').ok(empty === null || (Array.isArray(empty) && empty.length === 0));
    });`,
  ], { env: offlineEnv });
  assert.equal(probe2.code, 0, `${probe2.stdout}\n${probe2.stderr}`);
  const store2 = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  const wt2 = store2.items.find((i: { id: string }) => i.id === 'task-2').binding.worktreeRoot as string;
  writeFileSync(join(wt2, 'search.js'), 'export const empty = [];\nexport const ok = true;\n');
  fx.git(wt2, 'add', '.');
  fx.git(wt2, 'commit', '-m', 'offline change');
  assert.equal((await fx.run(['task', 'run-checks', 'task-2'], { env: offlineEnv })).code, 0);
  assert.equal((await fx.run(['task', 'record-review', 'task-2', '--pass', '--by', 'reviewer', '--evidence', 'ok'], { env: offlineEnv })).code, 0);

  fx.git(fx.repo, 'merge', '--ff-only', 'svega/task-2');
  const offlineMergeStatus = await fx.run(['task', 'status'], { env: offlineEnv });
  assert.equal(offlineMergeStatus.code, 0, offlineMergeStatus.stderr);
  assert.match(offlineMergeStatus.stdout, /task-2 Independent review passed → Commit included in target/);
  assert.equal(offlineMergeStatus.stdout.includes('PR #0'), false);
});
