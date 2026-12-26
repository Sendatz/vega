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
