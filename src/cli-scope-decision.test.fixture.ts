import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { tryCommitAllLooseSync } from './core/git.js';
import { defaultWorkStorePath } from './core/work.js';
import { makeFixture } from './work-cli.test.fixture.js';

const reproScript = "require('node:test')('value exists',async()=>{const {value}=await import('./example.js');require('node:assert/strict').ok(value>0);});";

export function makeScopeDecisionFixture(t: TestContext) {
  const fx = makeFixture(t, { 'example.js': 'export const value = 1;\n' });
  const { run, git } = fx;
  const task = async (...args: string[]) => {
    const result = await run(['task', ...args]);
    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
    return JSON.parse(result.stdout) as Record<string, unknown>;
  };
  const storePath = () => defaultWorkStorePath(fx.stateDir());
  const itemAt = (index: number) => JSON.parse(readFileSync(storePath(), 'utf8')).items[index] as Record<string, unknown>;
  const worktreeOf = (index: number) => (itemAt(index).binding as { worktreeRoot: string }).worktreeRoot;
  const commitChange = (index: number, value: number, message: string) => {
    const worktree = worktreeOf(index);
    writeFileSync(join(worktree, 'example.js'), `export const value = ${value};\n`);
    if (tryCommitAllLooseSync(worktree, { message }) === undefined) {
      git(worktree, 'add', '.');
      git(worktree, 'commit', '-m', message);
    }
  };
  const addTask = async (id: string, title: string, expected: string) => {
    await task('add', title, '--change', '--expected-result', expected, '--owner', 'maker', '--json');
    await task('reproduce', id, '--accept-passing-base', '--json', '--', process.execPath, '-e', reproScript);
  };
  const keyFor = (index: number) => {
    const current = itemAt(index);
    const gate = current.gate as Record<string, unknown>;
    return createHash('sha256').update(JSON.stringify([
      current.id, current.ownerId, gate.baseSha, gate.headSha, gate.policyHash, 1, 2, gate.ranAt,
    ])).digest('hex');
  };
  const reviews = async () => {
    const result = await run(['pr', 'list-reviews', '--json']);
    assert.equal(result.code, 0, result.stderr);
    return result.stdout;
  };
  return { fx, run, task, itemAt, commitChange, addTask, keyFor, reviews };
}
