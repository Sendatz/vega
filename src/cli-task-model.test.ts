import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { defaultWorkStorePath } from './core/work.js';
import { makeFixture, type RepoFixture } from './work-cli.test.fixture.js';

interface StoredTask {
  readonly id: string;
  readonly model?: string;
  readonly harness?: string;
}

interface Store {
  readonly nextSeq: number;
  readonly items: readonly StoredTask[];
}

const readStore = (fx: RepoFixture): Store =>
  JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8')) as Store;

function hashDirTree(dir: string): string {
  const hash = createHash('sha256');
  const walk = (cur: string, prefix: string): void => {
    for (const name of readdirSync(cur).sort()) {
      const rel = prefix === '' ? name : `${prefix}/${name}`;
      const full = join(cur, name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        hash.update(`L:${rel}:${readlinkSync(full)}\0`);
      } else if (st.isDirectory()) {
        hash.update(`D:${rel}\0`);
        walk(full, rel);
      } else if (st.isFile()) {
        hash.update(`F:${rel}\0`);
        hash.update(readFileSync(full));
        hash.update('\0');
      }
    }
  };
  walk(dir, '');
  return hash.digest('hex');
}

const snapshot = (fx: RepoFixture) => ({
  store: readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'),
  gitMetaDigest: hashDirTree(join(fx.repo, '.git')),
});

async function add(fx: RepoFixture, command: string, ...flags: string[]): Promise<StoredTask> {
  const result = await fx.run([command, 'add', 'Update notes', '--json', ...flags]);
  assert.equal(result.code, 0, result.stderr);
  return (JSON.parse(result.stdout) as { readonly item: StoredTask }).item;
}

function addExternalWorktree(fx: RepoFixture): string[] {
  const path = join(fx.root, 'external work ü');
  fx.git(fx.repo, 'worktree', 'add', '-b', 'external', path, 'main');
  return ['--worktree', path, '--branch', 'external'];
}

const identity = ({ model, harness }: StoredTask) => ({ model, harness });

const rejected: readonly (readonly [readonly string[], RegExp])[] = [
  [['--model', 'sonnet', '--harness', 'claude'], /--model/],
  [['--model', 'codex', '--harness', 'codex'], /--model/],
  [['--model', 'anthropic/sonnet'], /--model/],
  [['--model='], /--model/],
  [['--harness', 'claude'], /--model/],
  [['--model', 'vendor-large', '--harness', 'nope'], /Unknown agent harness/],
  [['--model', 'vendor-large', '--harness='], /Unknown agent harness/],
  [['--model', 'vendor-small', '--model', 'vendor-large'], /--model may be given only once/],
  [['--model=vendor-small', '--model', 'vendor-large'], /--model may be given only once/],
  [['--harness=claude', '--model', 'vendor-large', '--harness', 'codex'], /--harness may be given only once/],
  [['--harness', 'claude', '--harness=claude', '--model=vendor-large'], /--harness may be given only once/],
];

test('task add and work add reject bad identity before any reservation or worktree', async (t) => {
  const fx = makeFixture(t);
  await add(fx, 'task');
  const external = addExternalWorktree(fx);
  const before = snapshot(fx);

  for (const command of ['task', 'work']) {
    for (const [flags, message] of rejected) {
      for (const binding of [[], external]) {
        const result = await fx.run([command, 'add', 'Update notes', ...binding, ...flags]);
        const label = [command, ...binding, ...flags].join(' ');
        assert.equal(result.code, 1, label);
        assert.match(result.stderr, message, label);
        assert.deepEqual(snapshot(fx), before, label);
      }
    }
  }

  const early = await fx.run(['task', 'add', 'Update notes', '--model', 'vendor-large', '--model=vendor-large', '--base', 'missing']);
  assert.match(early.stderr, /--model may be given only once/);
});

test('task add and work add persist the checked identity on both bindings', async (t) => {
  const fx = makeFixture(t);
  const both = { model: 'anthropic/claude-sonnet-4-5', harness: 'claude' };

  assert.deepEqual(identity(await add(fx, 'task', '--model', both.model, '--harness', both.harness)), both);
  assert.deepEqual(identity(await add(fx, 'work', `--harness=${both.harness}`, `--model=${both.model}`)), both);
  assert.deepEqual(identity(await add(fx, 'work', ...addExternalWorktree(fx), '--harness', 'codex', '--model', 'gpt-5.1-codex')),
    { model: 'gpt-5.1-codex', harness: 'codex' });
  assert.deepEqual(identity(await add(fx, 'task', '--model', 'vendor-large')), { model: 'vendor-large', harness: undefined });
  assert.deepEqual(identity(await add(fx, 'work')), { model: undefined, harness: undefined });

  assert.deepEqual(readStore(fx).items.map(identity), [
    both,
    both,
    { model: 'gpt-5.1-codex', harness: 'codex' },
    { model: 'vendor-large', harness: undefined },
    { model: undefined, harness: undefined },
  ]);
});

test('next add leaves a legacy model row unchanged', async (t) => {
  const fx = makeFixture(t);
  await add(fx, 'task');
  const store = readStore(fx);
  const legacy = { ...store.items[0], model: 'sonnet' };
  writeFileSync(defaultWorkStorePath(fx.stateDir()), JSON.stringify({ ...store, items: [legacy] }));

  await add(fx, 'task', '--model', 'vendor-large', '--harness', 'claude');

  assert.deepEqual(readStore(fx).items[0], legacy);
});

test('identity options belong to task add only', async (t) => {
  const fx = makeFixture(t);
  await add(fx, 'task');

  for (const args of [['task'], ['task', 'status'], ['work', 'next'], ['task', 'reproduce', 'task-1']]) {
    for (const flag of ['--model', '--harness']) {
      const result = await fx.run([...args, flag, 'claude']);
      assert.equal(result.code, 1, `${args.join(' ')} ${flag}`);
      assert.match(result.stderr, new RegExp(`Unknown option '${flag}'`));
    }
  }

  const reproduced = await fx.run(['task', 'reproduce', 'task-1', '--accept-passing-base', '--',
    process.execPath, '-e', 'process.exit(process.argv.filter((arg) => arg === "--model").length === 2 ? 0 : 1)',
    '--', '--model', '--model']);
  assert.equal(reproduced.code, 0, reproduced.stderr);

  const help = await fx.run(['work', '--help']);
  assert.match(help.stdout, /\[--harness <id>\] \[--model <full-id>\]/);
});
