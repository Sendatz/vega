import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const PLAYBOOKS = ['change.md', 'bug-fix.md'] as const;

const ORDERED_STEPS = [
  /Open the pull request/,
  /`svega task status --json`/,
  /`gh pr view <n> --json headRefOid`/,
  /reconcile the task and PR before recording/i,
  /`svega task record-review <id> --pass/,
] as const;

const IDENTITY_CHECKS = [
  /open PR/,
  /`\.id` is `<id>`/,
  /`\.pr` is the opened PR number/,
  /`\.gate\.headSha` is the reviewed commit/,
  /live PR head[^.]*must equal that commit/,
  /mismatch or unavailable lookup/i,
] as const;

test('skills contract: change and bug-fix playbooks check the opened PR before recording the review', async () => {
  for (const name of PLAYBOOKS) {
    const text = await readFile(new URL(`../skills/svega/playbooks/${name}`, import.meta.url), 'utf8');
    const step = text.split('\n').find((line) => line.startsWith('7. '));
    assert.ok(step !== undefined, `${name} must keep step 7`);

    let previous = -1;
    for (const pattern of ORDERED_STEPS) {
      const position = step.search(pattern);
      assert.ok(position > previous, `${name} step 7 is missing or misorders ${pattern.source}`);
      previous = position;
    }
    for (const pattern of IDENTITY_CHECKS) assert.match(step, pattern, name);
  }
});

const BUDGET_ONLY_STEPS = [
  /\(attended check/,
  /`Candidate test-budget receipt required` as the only blocker/,
  /`work:<task-id>`/,
  /`gh pr view <n> [^`]*headRefOid[^`]*`/,
  /reviewed merge base \(`gate\.baseSha`\) for `<base>`/,
  /`baseRefOid` is the current target/,
  /`svega pr check-review --pr <n>`/,
  /`svega pr list-reviews --json`/,
  /\(`No verdict for <n>`\)/,
  /same verifier[^.]*`svega pr record-review --pr <n>`/,
  /`svega pr verify-budget --pr <n> --by <verifier>/,
  /repeat step 3/,
  /hold and reconcile/,
] as const;

test('skills contract: merge playbook recovers missing budget evidence without replacing the review branch', async () => {
  const text = await readFile(new URL('../skills/svega/playbooks/merge-pr.md', import.meta.url), 'utf8');
  const lines = text.split('\n');
  const budgetIndex = lines.findIndex((line) => line.includes('`Candidate test-budget receipt required`'));
  const budget = lines[budgetIndex];
  assert.ok(budget !== undefined, 'merge-pr.md must document the budget-only block');

  let previous = -1;
  for (const pattern of BUDGET_ONLY_STEPS) {
    const position = budget.search(pattern);
    assert.ok(position > previous, `budget-only branch is missing or misorders ${pattern.source}`);
    previous = position;
  }
  for (const pattern of [/PR number/, /base/, /head/, /owner/, /verifier/, /unavailable/]) assert.match(budget, pattern);

  const review = lines[budgetIndex + 1] ?? '';
  assert.match(review, /`blocked-no-verdict`[^.]*`playbooks\/review-change\.md`/);
  assert.match(review, /`blocked-unverified-loosening`[^.]*`svega pr approve-rule-change`/);
});
