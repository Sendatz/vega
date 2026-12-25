import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { runCli } from './cli-main.js';
import { resolveRepoStateDir } from './core/cache.js';
import { defaultVerdictLedgerPath } from './core/verdict-ledger.js';
import { createWork, defaultWorkStorePath, emptyWorkStore } from './core/work.js';
import type { VerdictRecord } from './types.js';

const T0 = '2026-01-01T00:00:00.000Z';
const T1 = '2026-01-01T01:00:00.000Z';
const HEAD = 'b'.repeat(40);
const LISTINGS = [['pr', 'list-reviews'], ['verdict', 'list']] as const;

function review(prRef: string, decision: VerdictRecord['decision'], recordedAt = T0): VerdictRecord {
  return {
    prRef, headSha: HEAD, baseSha: 'base', patchId: 'patch', ownerId: 'owner', verifierId: 'reviewer', decision,
    summary: 'Change value', liveEvidence: ['observed'], gateSummary: 'ok', gateLoosening: [], recordedAt,
  };
}

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-cli-retired-reviews-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  const git = join(cwd, '.git');
  for (const dir of ['objects', 'refs']) mkdirSync(join(git, dir), { recursive: true });
  writeFileSync(join(git, 'HEAD'), 'ref: refs/heads/main\n');
  const env = { HOME: join(root, 'home'), SVEGA_CACHE_DIR: join(root, 'cache') };
  const run = async (...args: readonly string[]) => {
    let stdout = '';
    let stderr = '';
    const code = await runCli(args, {
      cwd, env, stdout: (data) => { stdout += data; }, stderr: (data) => { stderr += data; },
    });
    assert.equal(code, 0, stderr);
    return stdout;
  };
  return { stateDir: resolveRepoStateDir(git, env), run };
}

test('both review listings mark withdrawn approvals and leave JSON evidence and stored records intact', async (t) => {
  const { stateDir, run } = fixture(t);
  const stored = [
    review('42', 'pass'), review('43', 'pass-notes'), review('44', 'pass'),
    review('45', 'fail'), review('46', 'pass-notes'), review('47', 'pass', T1),
  ];
  const retiredReviews = ['42', '43', '45', '47'].map((prRef) => ({ prRef, headSha: HEAD, recordedAt: T0 }));
  const task = createWork({
    title: 'Task', kind: 'change', ownerId: 'owner',
    binding: { ownership: 'vega', worktreeRoot: '/tmp/task', branch: 'svega/task-1', baseRef: 'refs/heads/main', baseSha: 'a'.repeat(40) },
  }, 'task-1', T0);
  const event = { at: T1, from: 'review-passed', to: 'in-progress', cause: 'gate', retiredReviews };
  const paths = [defaultVerdictLedgerPath({ evidenceDir: stateDir }), defaultWorkStorePath(stateDir)] as const;
  const contents = [stored, { ...emptyWorkStore(T0), nextSeq: 2, items: [{ ...task, history: [event] }] }]
    .map((value) => JSON.stringify(value));
  mkdirSync(stateDir, { recursive: true });
  paths.forEach((path, index) => writeFileSync(path, contents[index] ?? ''));
  for (const listing of LISTINGS) {
    assert.equal(await run(...listing), [
      '42 withdrawn (pass) — Change value', '43 withdrawn (pass-notes) — Change value', '44 pass — Change value',
      '45 fail — Change value', '46 pass-notes — Change value', '47 pass — Change value', '',
    ].join('\n'));
    assert.deepEqual(JSON.parse(await run(...listing, '--json')), stored.map((record) =>
      record.prRef === '42' || record.prRef === '43' ? { ...record, retired: true } : record));
  }
  assert.deepEqual(paths.map((path) => readFileSync(path, 'utf8')), contents);
});

test('both review listings keep the message for no recorded reviews', async (t) => {
  const { run } = fixture(t);
  for (const listing of LISTINGS) assert.equal(await run(...listing), 'No reviews recorded.\n');
});
