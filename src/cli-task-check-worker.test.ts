import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { defaultWorkStorePath } from './core/work.js';
import { makeFixture, type RepoFixture } from './work-cli.test.fixture.js';

const MODEL = 'claude-sonnet-5-5';
const catalog = [
  { id: MODEL, resolvedModel: MODEL, label: 'Sonnet 5.5' },
  { id: 'claude-opus-5-5', resolvedModel: 'claude-opus-5-5', label: 'Opus 5.5' },
];

interface Bound {
  readonly fx: RepoFixture;
  readonly worktree: string;
}

interface Store {
  readonly items: readonly Record<string, unknown>[];
}

const storePath = (fx: RepoFixture): string => defaultWorkStorePath(fx.stateDir());

async function bound(t: Parameters<typeof makeFixture>[0]): Promise<Bound> {
  const fx = makeFixture(t);
  const worktree = join(fx.root, 'external work ü');
  fx.git(fx.repo, 'worktree', 'add', '-b', 'external', worktree, 'main');
  const added = await fx.run(['task', 'add', 'Update notes', '--model', MODEL, '--harness', 'claude',
    '--worktree', worktree, '--branch', 'external']);
  assert.equal(added.code, 0, added.stderr);
  return { fx, worktree };
}

const observed = (worktree: string, overrides: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ harness: 'claude', workerId: 'worker-1', worktree, display: 'Sonnet 5.5', catalog, ...overrides });

function save(fx: RepoFixture, value: unknown): string {
  writeFileSync(join(fx.repo, 'observation.json'), typeof value === 'string' ? value : JSON.stringify(value));
  return 'observation.json';
}

const snapshot = (fx: RepoFixture) => ({
  store: readFileSync(storePath(fx), 'utf8'),
  refs: fx.git(fx.repo, 'for-each-ref'),
  worktrees: fx.git(fx.repo, 'worktree', 'list', '--porcelain'),
});

test('task check-worker and work alias match an explicit observation without writing', async (t) => {
  const { fx, worktree } = await bound(t);
  const file = save(fx, observed(worktree));
  const before = snapshot(fx);

  for (const command of ['task', 'work']) {
    const json = await fx.run([command, 'check-worker', 'task-1', 'worker-1', file, '--json']);
    assert.equal(json.code, 0, json.stderr);
    assert.deepEqual(JSON.parse(json.stdout), { kind: 'matched', harness: 'claude', model: MODEL });
    const text = await fx.run([command, 'check-worker', 'task-1', 'worker-1', file]);
    assert.equal(text.code, 0, text.stderr);
    assert.equal(text.stdout, `matched: ${MODEL} (claude)\n`);
  }

  assert.deepEqual(snapshot(fx), before);
});

test('check-worker reports each mismatch as a typed unverified result', async (t) => {
  const { fx, worktree } = await bound(t);
  const before = snapshot(fx);
  const [first] = catalog;
  const cases: readonly (readonly [string, Record<string, unknown>, string])[] = [
    ['other worker', { workerId: 'worker-2' }, 'binding'],
    ['other harness', { harness: 'codex' }, 'binding'],
    ['sibling worktree of the same name', { worktree: join(fx.root, 'sibling', 'external work ü') }, 'binding'],
    ['missing harness', { harness: undefined }, 'binding'],
    ['missing worktree', { worktree: undefined }, 'binding'],
    ['missing worker', { workerId: undefined }, 'binding'],
    ['missing display', { display: undefined }, 'binding'],
    ['conflicting catalog member', { catalog: [{ ...first, resolvedModel: 'claude-opus-5-5' }] }, 'catalog'],
    ['duplicate catalog member', { catalog: [first, first] }, 'catalog'],
    ['other display', { display: 'Opus 5.5' }, 'display'],
    ['shared label', { catalog: [first, { id: 'other-1', resolvedModel: 'other-1', label: 'Sonnet 5.5' }] }, 'display'],
  ];

  for (const [name, overrides, reason] of cases) {
    const file = save(fx, observed(worktree, overrides));
    const json = await fx.run(['task', 'check-worker', 'task-1', 'worker-1', file, '--json']);
    assert.equal(json.code, 1, name);
    assert.deepEqual(JSON.parse(json.stdout), { kind: 'unverified', reason }, name);
    const text = await fx.run(['task', 'check-worker', 'task-1', 'worker-1', file]);
    assert.equal(text.code, 1, name);
    assert.equal(text.stdout, `unverified: ${reason}\n`, name);
    assert.equal(text.stderr, '', name);
  }

  assert.deepEqual(snapshot(fx), before);
});

test('old and model-only rows stay unverified and never borrow identity from the file', async (t) => {
  const { fx, worktree } = await bound(t);
  const file = save(fx, observed(worktree, { model: MODEL }));
  const store = JSON.parse(readFileSync(storePath(fx), 'utf8')) as Store;

  for (const drop of [['model', 'harness'], ['harness']]) {
    const items = store.items.map((item) => ({
      ...Object.fromEntries(Object.entries(item).filter(([key]) => !drop.includes(key))), ownerId: MODEL,
    }));
    writeFileSync(storePath(fx), JSON.stringify({ ...store, items }));
    const before = snapshot(fx);
    const result = await fx.run(['task', 'check-worker', 'task-1', 'worker-1', file, '--json']);
    assert.equal(result.code, 1, drop.join());
    assert.deepEqual(JSON.parse(result.stdout), { kind: 'unverified', reason: 'request' }, drop.join());
    assert.deepEqual(snapshot(fx), before);
  }

  const ambiguous = store.items.map((item) => ({
    ...Object.fromEntries(Object.entries(item).filter(([key]) => key !== 'harness')), model: 'sonnet',
  }));
  writeFileSync(storePath(fx), JSON.stringify({ ...store, items: ambiguous }));
  const result = await fx.run(['task', 'check-worker', 'task-1', 'worker-1', file]);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, 'unverified: request\n');
});

test('check-worker rejects bad commands and files without leaking them or writing', async (t) => {
  const { fx, worktree } = await bound(t);
  const file = save(fx, observed(worktree));
  writeFileSync(join(fx.repo, 'duplicate.json'), `{"workerId":"secret-worker",${JSON.stringify(observed(worktree)).slice(1)}`);
  writeFileSync(join(fx.repo, 'broken.json'), '{"secret-worker":');
  writeFileSync(join(fx.repo, 'rounded.json'), '{"secret-worker":9007199254740993}');
  const before = snapshot(fx);
  const run = ['task', 'check-worker'];
  const rejected: readonly (readonly [readonly string[], RegExp])[] = [
    [run, /exactly three/],
    [[...run, 'task-1', 'worker-1'], /exactly three/],
    [[...run, 'task-1', 'worker-1', file, 'extra'], /exactly three/],
    [[...run, 'task-1', 'worker-1', file, '--', 'extra'], /exactly three/],
    [[...run, 'task-9', 'worker-1', file], /No task task-9/],
    [[...run, 'nope', 'worker-1', file], /Invalid task ID/],
    [[...run, 'task-1', 'worker-1', 'secret-missing.json'], /Could not read the observation file/],
    [[...run, 'task-1', 'worker-1', 'duplicate.json'], /unique keys/],
    [[...run, 'task-1', 'worker-1', 'broken.json'], /unique keys/],
    [[...run, 'task-1', 'worker-1', 'rounded.json'], /unique keys/],
    [[...run, 'task-1', 'worker-1', file, '--model', MODEL], /Unknown option '--model'/],
    [[...run, 'task-1', 'worker-1', file, '--harness', 'claude'], /Unknown option '--harness'/],
    [[...run, 'task-1', 'worker-1', file, '--bug'], /Unknown option '--bug'/],
    [[...run, 'task-1', 'worker-1', file, '--nope'], /Unknown option '--nope'/],
    [[...run, 'task-1', 'worker-1', file, '--json', '--json'], /--json may be given only once/],
    [[...run, 'task-1', 'worker-1', file, '--cwd', fx.repo], /--cwd may be given only once/],
    [['task', 'check-workers', 'task-1', 'worker-1', file], /Task action must be one of/],
  ];

  for (const [args, message] of rejected) {
    const result = await fx.run(args);
    const label = args.join(' ');
    assert.equal(result.code, 1, label);
    assert.match(result.stderr, message, label);
    assert.equal(result.stdout, '', label);
    assert.doesNotMatch(result.stderr, /secret|observation\.json|external work/, label);
  }

  assert.deepEqual(snapshot(fx), before);
  const help = await fx.run(['task', '--help']);
  assert.match(help.stdout, /svega task check-worker <task-id> <worker-id> <observation-file>/);
});
