import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { tryCommitAllLooseSync } from './core/git.js';
import { withAmbientEnv } from './core/signing-env.js';
import type { GateReport, ReadinessReport } from './types.js';

export const modules = [
  { id: 'core', root: 'src/core', allow: [] },
  { id: 'ui', root: 'src/ui', allow: ['core'] },
];
export const forbidden = "import { view } from '../ui/view.js';\nexport const added = view;\n";

export function fixture(t: TestContext, enforce: 'default' | 'advisory' = 'default') {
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
