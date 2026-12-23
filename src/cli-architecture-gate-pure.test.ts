import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { tryCommitAllLooseSync } from './core/git.js';
import { withAmbientEnv } from './core/signing-env.js';
import type { GateReport, ReadinessReport } from './types.js';

const modules = [
  { id: 'core', root: 'src/core', allow: [] },
  { id: 'ui', root: 'src/ui', allow: ['core'] },
];
const forbidden = "import { view } from '../ui/view.js';\nexport const added = view;\n";

function fixture(t: TestContext, enforce: 'default' | 'advisory' = 'default') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-cli-architecture-gate-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const env: NodeJS.ProcessEnv = {
    PATH: `${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
    HOME: root,
    SVEGA_CACHE_DIR: join(root, 'cache'),
    XDG_CONFIG_HOME: join(root, 'config'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
  };
  initCommittedGitRepo(repo, {
    '.svega.json': JSON.stringify({ architecture: { modules, enforce } }),
    'src/core/data.js': 'export const data = 1;\n',
    'src/ui/view.js': 'export const view = 1;\n',
  });
  const invoke = (...args: string[]) => runCliInProcess([...args, '--cwd', repo], { cwd: repo, env });
  return {
    root,
    invoke,
    readiness: async () => (JSON.parse((await invoke('context', '--json')).stdout) as { readonly readiness: ReadinessReport }).readiness,
    write: (path: string, text: string) => writeFileSync(join(repo, path), text),
    commit: () => assert.ok(withAmbientEnv(env, () => tryCommitAllLooseSync(repo, { message: 'Change' }))),
    check: async (...args: string[]) => {
      const { code, stdout, stderr } = await runCliInProcess(['check', '--cwd', repo, '--json', ...args], { cwd: repo, env });
      const report = JSON.parse(stdout) as GateReport & { readonly advisories: readonly string[] };
      const architecture = report.checks.find(({ tool }) => tool === 'architecture');
      assert.ok(architecture, stderr);
      return { code, report, architecture };
    },
  };
}

test('check passes a clean tree and fails an uncommitted forbidden import within the selected files', async (t) => {
  const { check, write } = fixture(t);
  const clean = await check();
  assert.deepEqual([clean.code, clean.report.status, clean.architecture.status], [0, 'pass', 'pass']);

  write('src/core/added.js', forbidden);
  const failed = await check();
  assert.deepEqual([failed.code, failed.report.status, failed.architecture.status], [1, 'fail', 'fail']);
  assert.deepEqual(failed.architecture.blocking.map(({ ruleId, file }) => [ruleId, file]), [
    ['architecture/forbidden-edge', 'src/core/added.js'],
  ]);

  const unrelated = await check('--files', 'src/ui/view.js');
  assert.deepEqual([unrelated.code, unrelated.architecture.status, unrelated.architecture.blocking], [0, 'pass', []]);
  const selected = await check('--files', 'src/core/added.js');
  assert.deepEqual([selected.code, selected.architecture.blocking.length], [1, 1]);
});

test('check grandfathers a base architecture violation unless the run is full', async (t) => {
  const { check, commit, write } = fixture(t);
  write('src/core/added.js', forbidden);
  commit();
  const ratcheted = await check();
  assert.deepEqual([ratcheted.code, ratcheted.architecture.suppressedBaselineCount], [0, 1]);
  const full = await check('--full');
  assert.deepEqual([full.code, full.architecture.status], [1, 'fail']);
});

test('check reports advisory architecture violations without failing', async (t) => {
  const { check, write } = fixture(t, 'advisory');
  write('src/core/added.js', forbidden);
  const advised = await check();
  assert.deepEqual([advised.code, advised.architecture.status, advised.architecture.blocking], [0, 'pass', []]);
  assert.ok(advised.report.advisories.includes(
    'Architecture advisory: 1 new architecture violation(s) detected (enforce: advisory).',
  ));
  const unrelated = await check('--files', 'src/ui/view.js');
  assert.deepEqual(unrelated.report.advisories.filter((line) => line.startsWith('Architecture')), []);
});

test('readiness counts repository architecture and locked organization architecture as configured gates', async (t) => {
  const { invoke, readiness, root, write } = fixture(t);
  const repository = await readiness();
  assert.equal(repository.level, 'custom-configured');
  assert.ok(repository.gate.effective.includes('architecture'));
  assert.ok(!repository.gaps.some(({ id }) => id === 'no-project-checks'));

  write('.svega.json', '{}');
  assert.equal((await readiness()).level, 'built-in-only');
  const pack = join(root, 'org-pack');
  mkdirSync(pack);
  writeFileSync(join(pack, 'svega-pack.json'), JSON.stringify({
    version: 1, id: 'acme-org', name: 'Acme', scope: 'org', architecture: { modules, enforce: 'locked' },
  }));
  const added = await invoke('pack', 'add', pack);
  assert.equal(added.code, 0, added.stderr);
  const locked = await readiness();
  assert.equal(locked.level, 'shared-rules-locked');
  assert.ok(locked.gate.effective.includes('architecture'));
});
