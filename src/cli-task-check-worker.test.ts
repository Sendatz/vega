import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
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

function snapshotGitSubdir(dir: string): readonly string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true })
    .map(String)
    .sort()
    .map((rel) => {
      const full = join(dir, rel);
      return statSync(full).isFile() ? `${rel}:${readFileSync(full, 'utf8')}` : `${rel}/`;
    });
}

const snapshot = (fx: RepoFixture) => ({
  store: readFileSync(storePath(fx), 'utf8'),
  refs: snapshotGitSubdir(join(fx.repo, '.git', 'refs')),
  worktrees: snapshotGitSubdir(join(fx.repo, '.git', 'worktrees')),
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

