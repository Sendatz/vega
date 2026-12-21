import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RepoFixture } from './work-cli.test.fixture.js';

export async function registerModes(fx: RepoFixture, tests: Record<string, { command: string }>) {
  const pack = join(fx.root, 'timings-pack');
  mkdirSync(pack);
  writeFileSync(join(pack, 'svega-pack.json'), JSON.stringify({
    version: 1, id: 'timings', name: 'timings', scope: 'project', tests,
  }));
  const added = await fx.run(['pack', 'add', pack]);
  assert.equal(added.code, 0, added.stderr);
  return pack;
}

export function timings(path: string) {
  return readFileSync(path, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line) as {
    timestamp: string; mode: string; status: string; durationMs: number; worktreeId: string;
  });
}

export const passingTest = "import test from 'node:test'; test('passes', () => {});";
