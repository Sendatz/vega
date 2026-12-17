import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ensureDir, resolveCacheRoot, resolveRepoStateDir } from './core/cache.js';
import { defaultWorkStorePath, workArtifactsDir } from './core/work.js';

const cli = fileURLToPath(new URL('./cli.js', import.meta.url));

async function makeCheckedTask(t: test.TestContext) {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = realpathSync(mkdtempSync(join(cacheRoot, 'svega-scope-trigger-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  mkdirSync(repo);
  mkdirSync(home);
  const env: NodeJS.ProcessEnv = {
    PATH: [dirname(process.execPath), process.env.PATH].join(delimiter),
    HOME: home,
    TMPDIR: root,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
  };
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  const svega = (...args: string[]) =>
    execFileSync(process.execPath, [cli, '--cwd', repo, '--home', home, ...args], { cwd: repo, env, encoding: 'utf8', timeout: 60_000 });

  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test User');
  git(repo, 'config', 'user.email', 'test@example.com');
  writeFileSync(join(repo, 'notes.js'), 'export const v = 1;\n');
  writeFileSync(join(repo, 'old.txt'), 'original file\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'init');
  svega('task', 'add', 'Extend notes', '--change', '--expected-result', 'notes are extended', '--owner', 'implementer');
  svega('task', 'reproduce', 'task-1', '--accept-passing-base', '--', process.execPath, '-e', `
    const assert = require('node:assert/strict');
    require('node:test')('notes exports a positive integer', async () => {
      const { v } = await import('./notes.js');
      assert.ok(Number.isInteger(v) && v > 0);
    });
  `);

  const stateDir = resolveRepoStateDir(realpathSync(git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir')), env);
  const store = JSON.parse(readFileSync(defaultWorkStorePath(stateDir), 'utf8'));
  const worktree = String(store.items[0].binding.worktreeRoot);
  writeFileSync(join(worktree, 'notes.js'), 'export const v = 2;\nexport const a = 1;\nexport const b = 1;\nexport const c = 1;\nexport const d = 1;\nexport const e = 1;\n');
  writeFileSync(join(worktree, 'blob.bin'), Buffer.from([0, 1, 2, 0, 10, 10, 10]));
  git(worktree, 'add', '.');
  git(worktree, 'commit', '-m', 'extend notes');

  return {
    runChecks: (...args: string[]) => svega('task', 'run-checks', 'task-1', ...args),
    runNext: (...args: string[]) => svega('task', 'next', ...args),
    readItem: () => JSON.parse(readFileSync(defaultWorkStorePath(stateDir), 'utf8')).items[0],
    readGateArtifact: () => JSON.parse(readFileSync(join(workArtifactsDir(stateDir, 'task-1'), 'gate.json'), 'utf8')),
    renameScopeFiles: () => {
      git(worktree, 'config', 'core.quotepath', 'false');
      git(worktree, 'mv', 'old.txt', 'new.txt');
      writeFileSync(join(worktree, '例.txt'), 'unicode file\n');
      git(worktree, 'add', '.');
      git(worktree, 'commit', '-m', 'rename and add files');
    },
    configurePinnedTwoLineRenameDiff: () => {
      git(worktree, 'reset', '--hard', 'HEAD~1');
      writeFileSync(join(worktree, 'notes.js'), 'export const v = 2;\n');
      git(worktree, 'mv', 'old.txt', 'new.txt');
      git(worktree, 'add', '.');
      git(worktree, 'commit', '-m', 'two-line change and rename');
    },
    addOtherTask: () => svega('task', 'add', 'Review other notes', '--change', '--expected-result', 'other notes are reviewed', '--owner', 'implementer'),
    disableRenameDetection: () => git(worktree, 'config', 'diff.renames', 'false'),
    mismatchStoredScopeRecord: () => {
      const storePath = defaultWorkStorePath(stateDir);
      const store = JSON.parse(readFileSync(storePath, 'utf8'));
      store.items[0].gate.scopeReview.baseSha = 'f'.repeat(40);
      writeFileSync(storePath, JSON.stringify(store));
    },
    mismatchStoredScopeCount: () => {
      const storePath = defaultWorkStorePath(stateDir);
      const store = JSON.parse(readFileSync(storePath, 'utf8'));
      store.items[0].gate.scopeReview.changedLineCount = 8;
      writeFileSync(storePath, JSON.stringify(store));
    },
  };
}

test('task run-checks adds no scope review advisory within the line budget', async (t) => {
  const { runChecks } = await makeCheckedTask(t);

  for (const budget of [[], ['--max-diff-lines', '7']]) {
    const text = runChecks(...budget);
    assert.match(text, /Checks passed/);
    assert.doesNotMatch(text, /Scope review/);
    assert.equal(Object.hasOwn(JSON.parse(runChecks(...budget, '--json')), 'scopeReview'), false);
  }
});

test('task run-checks asks for an AI scope review when the diff exceeds --max-diff-lines', async (t) => {
  const { runChecks, runNext, readItem, readGateArtifact } = await makeCheckedTask(t);

  const json = JSON.parse(runChecks('--max-diff-lines', '5', '--json'));
  assert.equal(json.scopeReview.action, 'needs-ai-scope-review');
  assert.deepEqual(json.scopeReview.budget.reasons, ['changed lines 7 exceed budget 5']);
  const item = readItem();
  const artifact = readGateArtifact();
  const record = item.gate.scopeReview;
  assert.deepEqual(record, artifact.proof.scopeReview);
  assert.equal(record.changedLineCount, 7);
  assert.equal(record.maxDiffLines, 5);
  assert.deepEqual(
    { baseSha: record.baseSha, headSha: record.headSha, policyHash: record.policyHash },
    { baseSha: item.gate.baseSha, headSha: item.gate.headSha, policyHash: item.gate.policyHash },
  );
  assert.ok(json.kickoff.includes(json.scopeReview.prompt));
  const next = JSON.parse(runNext('--json'));
  assert.equal(Array.isArray(next), true);
  const action = next.find((entry: { id: string }) => entry.id === 'task-1');
  assert.ok(action.kickoff.includes(json.scopeReview.prompt));
  assert.ok(action.kickoff.includes(item.gate.headSha));
  assert.equal(action.kickoff.split('\n')[0], json.kickoff.split('\n')[0]);

  const text = runChecks('--max-diff-lines', '5');
  assert.equal((text.match(/Scope review advisory \(diff exceeded 5 lines\):/g) ?? []).length, 1);
  assert.ok(text.includes('Expected result: notes are extended'));
  assert.ok(text.includes('- blob.bin\n- notes.js'));
  assert.ok(text.includes('Return either `approve`') && text.includes('or `split`'));
  assert.ok(text.indexOf('Scope review advisory') < text.lastIndexOf('\nnext: '));
});

test('task next preserves the original prompt file labels for renames and Unicode names', async (t) => {
  const { runChecks, runNext, renameScopeFiles } = await makeCheckedTask(t);
  renameScopeFiles();

  const original = JSON.parse(runChecks('--max-diff-lines', '1', '--json'));
  assert.equal(original.scopeReview.action, 'needs-ai-scope-review');
  assert.match(original.scopeReview.budget.reasons[0], /changed lines \d+ exceed budget 1/);
  assert.ok(original.scopeReview.prompt.includes('old.txt => new.txt'));
  assert.ok(original.scopeReview.prompt.includes('例.txt'));

  const nextJson = JSON.parse(runNext('--json'));
  const action = nextJson.find((entry: { id: string }) => entry.id === 'task-1');
  assert.ok(action.kickoff.includes(original.scopeReview.prompt));

  const nextText = runNext();
  assert.ok(nextText.includes(original.scopeReview.prompt));
});

test('a later in-budget gate clears the persisted advisory and next kickoff', async (t) => {
  const { runChecks, runNext, readItem, readGateArtifact } = await makeCheckedTask(t);

  runChecks('--max-diff-lines', '5', '--json');
  const output = JSON.parse(runChecks('--max-diff-lines', '7', '--json'));
  const item = readItem();
  const artifact = readGateArtifact();
  assert.equal(Object.hasOwn(output, 'scopeReview'), false);
  assert.equal(Object.hasOwn(item.gate, 'scopeReview'), false);
  assert.equal(Object.hasOwn(artifact.proof, 'scopeReview'), false);
  assert.equal(output.kickoff.includes('Scope review advisory'), false);
  const next = JSON.parse(runNext('--json'));
  const action = next.find((entry: { id: string }) => entry.id === 'task-1');
  assert.equal(action.kickoff.includes('Scope review advisory'), false);
});

test('task next holds review when persisted scope evidence no longer matches its gate', async (t) => {
  const { runChecks, runNext, mismatchStoredScopeRecord } = await makeCheckedTask(t);

  runChecks('--max-diff-lines', '5', '--json');
  mismatchStoredScopeRecord();
  const actions = JSON.parse(runNext('--json'));
  const action = actions.find((entry: { id: string }) => entry.id === 'task-1');
  assert.equal(action.actor, 'none');
  assert.match(action.action, /hold independent review: persisted scope review evidence is inconsistent or unreadable/);
  assert.equal(Object.hasOwn(action, 'command'), false);
  assert.equal(Object.hasOwn(action, 'kickoff'), false);
});

test('task next holds review when the pinned diff count changes after a rename reobservation', async (t) => {
  const { runChecks, runNext, readItem, configurePinnedTwoLineRenameDiff, addOtherTask, disableRenameDetection } = await makeCheckedTask(t);
  configurePinnedTwoLineRenameDiff();

  runChecks('--max-diff-lines', '1', '--json');
  const item = readItem();
  assert.equal(item.gate.scopeReview.changedLineCount, 2);
  addOtherTask();

  const matching = JSON.parse(runNext('--json'));
  const matchingAction = matching.find((entry: { id: string }) => entry.id === 'task-1');
  assert.equal(matchingAction.actor, 'verifier');
  assert.ok(matchingAction.kickoff.includes('Scope review advisory (diff exceeded 1 lines):'));
  const otherMatchingAction = matching.find((entry: { id: string }) => entry.id === 'task-2');
  assert.equal(otherMatchingAction.actor, 'owner');
  assert.ok(otherMatchingAction.kickoff);

  disableRenameDetection();
  const changed = JSON.parse(runNext('--json'));
  const changedAction = changed.find((entry: { id: string }) => entry.id === 'task-1');
  assert.equal(changedAction.actor, 'none');
  assert.match(changedAction.action, /hold independent review: persisted scope review evidence is inconsistent or unreadable/);
  assert.equal(Object.hasOwn(changedAction, 'command'), false);
  assert.equal(Object.hasOwn(changedAction, 'kickoff'), false);
  const otherChangedAction = changed.find((entry: { id: string }) => entry.id === 'task-2');
  assert.equal(otherChangedAction.actor, 'owner');
  assert.ok(otherChangedAction.kickoff);
});

test('task next holds review when the persisted scope count is changed from the pinned diff count', async (t) => {
  const { runChecks, runNext, readItem, configurePinnedTwoLineRenameDiff, addOtherTask, mismatchStoredScopeCount } = await makeCheckedTask(t);
  configurePinnedTwoLineRenameDiff();

  runChecks('--max-diff-lines', '1', '--json');
  const item = readItem();
  assert.equal(item.gate.scopeReview.changedLineCount, 2);
  addOtherTask();

  const matching = JSON.parse(runNext('--json'));
  const matchingAction = matching.find((entry: { id: string }) => entry.id === 'task-1');
  assert.equal(matchingAction.actor, 'verifier');
  assert.ok(matchingAction.kickoff.includes('Scope review advisory (diff exceeded 1 lines):'));

  mismatchStoredScopeCount();
  const changed = JSON.parse(runNext('--json'));
  const changedAction = changed.find((entry: { id: string }) => entry.id === 'task-1');
  assert.equal(changedAction.actor, 'none');
  assert.match(changedAction.action, /hold independent review: persisted scope review evidence is inconsistent or unreadable/);
  assert.equal(Object.hasOwn(changedAction, 'command'), false);
  assert.equal(Object.hasOwn(changedAction, 'kickoff'), false);
  const otherAction = changed.find((entry: { id: string }) => entry.id === 'task-2');
  assert.equal(otherAction.actor, 'owner');
  assert.ok(otherAction.kickoff);
});
