import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { initCommittedGitRepo } from '../cli-test-runner.test.fixture.js';
import { withAmbientEnv } from '../core/signing-env.js';
import { runGateArchitectureCheck, type ArchitectureGateOptions } from './architecture-worktree.js';

const policy = {
  modules: [
    { id: 'core', root: 'src/core', allow: [] },
    { id: 'ui', root: 'src/ui', allow: ['core'] },
  ],
  retired: [{ module: 'core', export: 'oldFetch', replacement: 'fetchData' }],
};
const files = {
  'src/core/data.ts': 'export const fetchData = 1;\nexport const oldFetch = 1;\n',
  'src/core/legacy.ts': "import { view } from '../ui/view.js';\nexport const legacy = view;\n",
  'src/ui/view.ts': 'export const view = 1;\n',
};
const forbidden = "import { view } from '../ui/view.js';\nexport const added = view;\n";
const gitEnv = { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1' };

function fixture(t: TestContext) {
  const repoRoot = realpathSync(mkdtempSync(join(tmpdir(), 'svega-architecture-worktree-')));
  t.after(() => rmSync(repoRoot, { recursive: true, force: true }));
  initCommittedGitRepo(repoRoot, files);
  return {
    write: (path: string, text: string) => writeFileSync(join(repoRoot, path), text),
    remove: (path: string) => rmSync(join(repoRoot, path)),
    link: (target: string, path: string) => symlinkSync(target, join(repoRoot, path)),
    check: (options: Partial<ArchitectureGateOptions> = {}) => withAmbientEnv(gitEnv, () => runGateArchitectureCheck({
      repoRoot, baseSha: 'a'.repeat(40), policy, readBaseSources: async () => new Map(Object.entries(files)), ...options,
    })),
  };
}

test('architecture gate ratchets violations that already exist at the base', async (t) => {
  const { check } = fixture(t);
  const { durationMs, ...result } = await check();
  assert.ok(durationMs >= 0);
  assert.deepEqual(result, {
    tool: 'architecture', mode: 'diff-files', status: 'pass', evidence: 'static', execution: 'success',
    blocking: [], suppressedBaselineCount: 1, command: 'svega check (architecture)',
  });
});

test('architecture gate blocks a forbidden edge in an uncommitted file', async (t) => {
  const { check, write } = fixture(t);
  write('src/core/added.ts', forbidden);
  const result = await check();
  assert.equal(result.status, 'fail');
  assert.equal(result.execution, 'failure');
  assert.equal(result.suppressedBaselineCount, 1);
  assert.deepEqual(result.blocking.map(({ tool, ruleId, file, line, severity }) => [tool, ruleId, file, line, severity]), [
    ['architecture', 'architecture/forbidden-edge', 'src/core/added.ts', 1, 'error'],
  ]);
  assert.match(result.blocking[0]?.message ?? '', /must not depend on module "ui".*\(Route the dependency/);
  const advisory = await check({ policy: { ...policy, enforce: 'advisory' } });
  assert.deepEqual([advisory.status, advisory.blocking], ['pass', []]);
});

test('architecture gate blocks a retired export introduced by editing a tracked file', async (t) => {
  const { check, write } = fixture(t);
  write('src/ui/view.ts', "import { oldFetch } from '../core/data.js';\nexport const view = oldFetch;\n");
  const result = await check();
  assert.equal(result.status, 'fail');
  assert.deepEqual(result.blocking.map(({ ruleId, file }) => [ruleId, file]), [['architecture/retired-import', 'src/ui/view.ts']]);
});

test('full architecture gate also blocks base violations without reading the base', async (t) => {
  const { check, write } = fixture(t);
  write('src/core/added.ts', forbidden);
  const result = await check({ full: true, readBaseSources: async () => assert.fail('base must not be read') });
  assert.equal(result.status, 'fail');
  assert.equal(result.suppressedBaselineCount, 0);
  assert.deepEqual(result.blocking.map(({ file }) => file), ['src/core/added.ts', 'src/core/legacy.ts']);
});

test('architecture gate ignores deleted tracked files and symbolic links', async (t) => {
  const { check, link, remove } = fixture(t);
  link('legacy.ts', 'src/core/linked.ts');
  remove('src/core/legacy.ts');
  const result = await check();
  assert.deepEqual([result.status, result.suppressedBaselineCount], ['pass', 0]);
});
