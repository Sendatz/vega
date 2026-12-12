import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveRepoStateDir } from './core/cache.js';
import { defaultWorkStorePath } from './core/work.js';

const cli = fileURLToPath(new URL('./cli.js', import.meta.url));


function writeExercisePack(root: string): string {
  const dir = join(root, 'exercise-pack');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'svega-pack.json'), JSON.stringify({
    version: 1, id: 'fixture-exercise', name: 'fixture-exercise', scope: 'project',
    checks: [{ id: 'fixture-exercise-check', command: 'node "${packDir}/exercise.mjs"', parser: 'exit-code', evidence: 'exercise' }],
  }));
  writeFileSync(join(dir, 'exercise.mjs'), [
    "import assert from 'node:assert/strict';",
    "import { execFileSync } from 'node:child_process';",
    "import { join } from 'node:path';",
    "import { pathToFileURL } from 'node:url';",
    "const files = execFileSync('git', ['ls-files', '*.js'], { encoding: 'utf8' }).split('\\n').filter((file) => file !== '' && !/\\.test\\.js$|__tests__/.test(file));",
    "assert.ok(files.length > 0, 'fixture has no source modules to exercise');",
    "for (const file of files) {",
    "  const exported = await import(pathToFileURL(join(process.cwd(), file)).href);",
    "  assert.ok(Object.keys(exported).length > 0, `${file} exports nothing`);",
    "  if (file === 'notes.js') assert.ok(Number.isInteger(exported.v) && exported.v >= 1, 'notes.js v export');",
    "}",
    "",
  ].join('\n'));
  return dir;
}

function makeCheckedTask(t: test.TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-scope-trigger-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  mkdirSync(repo);
  mkdirSync(home);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
  };
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const svega = (...args: string[]) =>
    execFileSync(process.execPath, [cli, '--cwd', repo, '--home', home, ...args], { cwd: repo, env, encoding: 'utf8', timeout: 60_000 });

  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test User');
  git(repo, 'config', 'user.email', 'test@example.com');
  writeFileSync(join(repo, 'notes.js'), 'export const v = 1;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'init');
  svega('pack', 'register', writeExercisePack(root), '--trust');
    svega('task', 'add', 'Extend notes', '--change', '--expected-result', 'notes are extended', '--owner', 'implementer');

  const stateDir = resolveRepoStateDir(realpathSync(git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir')), env);
  const store = JSON.parse(readFileSync(defaultWorkStorePath(stateDir), 'utf8'));
  const worktree = String(store.items[0].binding.worktreeRoot);
  writeFileSync(join(worktree, 'notes.js'), 'export const v = 2;\nexport const a = 1;\nexport const b = 1;\nexport const c = 1;\nexport const d = 1;\nexport const e = 1;\n');
  writeFileSync(join(worktree, 'blob.bin'), Buffer.from([0, 1, 2, 0, 10, 10, 10]));
  git(worktree, 'add', '.');
  git(worktree, 'commit', '-m', 'extend notes');

  return { runChecks: (...args: string[]) => svega('task', 'run-checks', 'task-1', ...args) };
}

test('task run-checks adds no scope review advisory within the line budget', (t) => {
  const { runChecks } = makeCheckedTask(t);

  for (const budget of [[], ['--max-diff-lines', '7']]) {
    const text = runChecks(...budget);
    assert.match(text, /Checks passed/);
    assert.doesNotMatch(text, /Scope review/);
    assert.equal(Object.hasOwn(JSON.parse(runChecks(...budget, '--json')), 'scopeReview'), false);
  }
});

test('task run-checks asks for an AI scope review when the diff exceeds --max-diff-lines', (t) => {
  const { runChecks } = makeCheckedTask(t);

  const json = JSON.parse(runChecks('--max-diff-lines', '5', '--json'));
  assert.equal(json.scopeReview.action, 'needs-ai-scope-review');
  assert.deepEqual(json.scopeReview.budget.reasons, ['changed lines 7 exceed budget 5']);

  const text = runChecks('--max-diff-lines', '5');
  assert.match(text, /Scope review advisory \(diff exceeded 5 lines\):/);
  assert.match(text, /Expected result: notes are extended/);
  assert.match(text, /- blob\.bin\n- notes\.js/);
  assert.match(text, /Return either `approve` .* or `split`/);
  assert.ok(text.indexOf('Scope review advisory') < text.lastIndexOf('\nnext: '));
});
