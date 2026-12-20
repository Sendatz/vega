import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { defaultWorkStorePath } from './core/work.js';
import type { RepoFixture } from './work-cli.test.fixture.js';

export interface StoredTask {
  readonly id: string;
  readonly model?: string;
  readonly harness?: string;
}

export interface Store {
  readonly nextSeq: number;
  readonly items: readonly StoredTask[];
}

export const readStore = (fx: RepoFixture): Store =>
  JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8')) as Store;

function hashDirTree(dir: string): string {
  const hash = createHash('sha256');
  const walk = (cur: string, prefix: string): void => {
    const entries = readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      const full = join(cur, entry.name);
      if (entry.isSymbolicLink()) {
        hash.update(`L:${rel}:${readlinkSync(full)}\0`);
      } else if (entry.isDirectory()) {
        hash.update(`D:${rel}\0`);
        walk(full, rel);
      } else if (entry.isFile()) {
        hash.update(`F:${rel}\0`);
        hash.update(readFileSync(full));
        hash.update('\0');
      } else {
        const st = lstatSync(full);
        if (st.isSymbolicLink()) hash.update(`L:${rel}:${readlinkSync(full)}\0`);
        else if (st.isDirectory()) { hash.update(`D:${rel}\0`); walk(full, rel); }
        else if (st.isFile()) { hash.update(`F:${rel}\0`); hash.update(readFileSync(full)); hash.update('\0'); }
      }
    }
  };
  walk(dir, '');
  return hash.digest('hex');
}

export const snapshot = (fx: RepoFixture) => ({
  store: readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'),
  gitMetaDigest: hashDirTree(join(fx.repo, '.git')),
});

export async function add(fx: RepoFixture, command: string, ...flags: string[]): Promise<StoredTask> {
  const result = await fx.run([command, 'add', 'Update notes', '--json', ...flags]);
  assert.equal(result.code, 0, result.stderr);
  return (JSON.parse(result.stdout) as { readonly item: StoredTask }).item;
}

export function addExternalWorktree(fx: RepoFixture): string[] {
  const path = join(fx.root, 'external work ü');
  fx.git(fx.repo, 'worktree', 'add', '-b', 'external', path, 'main');
  return ['--worktree', path, '--branch', 'external'];
}

export const identity = ({ model, harness }: StoredTask) => ({ model, harness });

export const rejected: readonly (readonly [readonly string[], RegExp])[] = [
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
