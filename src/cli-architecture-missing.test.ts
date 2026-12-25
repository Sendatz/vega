import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { tryCommitAllLooseSync, tryResolveLooseHeadSync } from './core/git.js';
import { withAmbientEnv } from './core/signing-env.js';

const isolatedGitEnv: NodeJS.ProcessEnv = {
  PATH: `${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};

const suggestion = 'Commit the missing file or correct the specifier. Keep it if a build step or another loader supplies the module.';

interface AuditJson {
  readonly status: 'pass' | 'fail';
  readonly findings: readonly {
    readonly ruleId: string;
    readonly file: string;
    readonly line: number;
    readonly introduced: boolean;
  }[];
  readonly proposals: readonly {
    readonly kind: string;
    readonly file: string;
    readonly line: number;
    readonly column: number;
    readonly message: string;
    readonly suggestion: string;
  }[];
  readonly modules: readonly { readonly id: string; readonly dependsOn: readonly string[] }[];
  readonly migrationPreview: readonly { readonly file: string; readonly oldText: string; readonly newText: string }[];
  readonly sourceFiles: number;
}

function messageFor(specifier: string): string {
  return `Relative module specifier ${JSON.stringify(specifier)} matches no JavaScript or TypeScript source file in this snapshot.`;
}

function notice(location: string, specifier: string): string {
  return `${location} ${messageFor(specifier)}`;
}

function setup(t: TestContext, files: Readonly<Record<string, string>>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-cli-architecture-missing-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const policy = join(root, 'policy.json');
  writeFileSync(policy, JSON.stringify({
    modules: [
      { id: 'core', root: 'src/core', allow: [] },
      { id: 'ui', root: 'src/ui', allow: ['core'] },
    ],
    retired: [{ module: 'core', export: 'oldFetch', replacement: 'fetchData' }],
  }));
  initCommittedGitRepo(repo, files, 'base');
  const base = withAmbientEnv(isolatedGitEnv, () => tryResolveLooseHeadSync(repo));
  assert.ok(base !== undefined);
  const write = (changes: Readonly<Record<string, string>>): void => {
    for (const [path, text] of Object.entries(changes)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), text);
    }
  };
  const commit = (message: string): string => {
    const sha = withAmbientEnv(isolatedGitEnv, () => tryCommitAllLooseSync(repo, { message }));
    assert.ok(sha !== undefined);
    return sha;
  };
  const audit = async (from: string, to: string) => {
    const args = ['audit-architecture', '--cwd', repo, '--policy', policy, '--base', from, '--head', to];
    const json = await runCliInProcess([...args, '--json'], { cwd: repo, env: isolatedGitEnv });
    const text = await runCliInProcess(args, { cwd: repo, env: isolatedGitEnv });
    assert.deepEqual([json.stderr, text.stderr], ['', '']);
    assert.equal(text.code, json.code);
    const report = JSON.parse(json.stdout) as AuditJson;
    const notices = report.proposals
      .filter(({ kind }) => kind === 'unresolved-import')
      .map(({ file, line, column, message }) => `${file}:${line}:${column} ${message}`);
    const printed = [...text.stdout.matchAll(/^ {2}unresolved-import (\S+)\n {4}(.+)\n {4}Suggestion: .+$/gm)]
      .map(([, location, message]) => `${location} ${message}`);
    assert.deepEqual(printed, notices);
    assert.ok(text.stdout.startsWith(`Architecture audit: ${report.status} `));
    return { code: json.code, report, notices, text: text.stdout };
  };
  return { base, write, commit, audit };
}

test('an uncommitted file cannot hide an unresolved import in a committed snapshot', async (t) => {
  const { base, write, commit, audit } = setup(t, { 'src/view.ts': 'const view = 1;\n' });
  write({ 'src/view.ts': "import './missing.js';\n" });
  const head = commit('import a missing module');
  write({ 'src/missing.ts': 'const masked = 1;\n' });

  const missing = await audit(base, head);
  assert.equal(missing.code, 0);
  assert.equal(missing.report.status, 'pass');
  assert.deepEqual(missing.report.findings, []);
  assert.deepEqual(missing.report.migrationPreview, []);
  assert.deepEqual(missing.report.proposals, [{
    kind: 'unresolved-import', file: 'src/view.ts', line: 1, column: 1, message: messageFor('./missing.js'), suggestion,
  }]);

  const repaired = await audit(head, commit('commit the missing module'));
  assert.equal(repaired.code, 0);
  assert.deepEqual(repaired.report.proposals, []);
});

test('unresolved relative modules are listed beside real violations without changing them', async (t) => {
  const { base, write, commit, audit } = setup(t, {
    'src/core/data.ts': 'export const oldFetch = 1;\nexport const fetchData = 2;\n',
    'src/core/real.ts': 'export const real = 1;\n',
    'src/ui/view.ts': 'export const view = 1;\n',
  });
  write({
    'src/core/forms.ts': [
      "import value, { a as b } from './missing';",
      "import type { T } from './types.js';",
      "export { c as d } from './named.ts';",
      "export * from './star.mjs';",
      "export type { U } from '../absent/index.cjs';",
      "import legacy = require('./legacy.cts');",
      "export const lazy = () => import('./lazy.tsx');",
      "  const common = require('./common.jsx'), again = require('./common.jsx');",
      "type Shape = import('./shape.mts').Shape;",
      "import '.';",
      "import '..';",
      "import '../../../outside.js';",
      "import './missing';",
      '',
    ].join('\n'),
    'src/core/leak.ts': "import { view } from '../ui/view.js';\nimport './absent.js';\nexport const leak = view;\n",
    'src/core/page.jsx': "export { gone } from './gone.js';\n",
    'src/core/quiet.ts': [
      "import { real } from './real.js';",
      "import { real as extensionless } from './real';",
      "import 'package';",
      "import '@scope/package/file.js';",
      "import '#internal';",
      "import '/absolute.js';",
      "import './style.css';",
      "import './data.json';",
      "import './.env';",
      "import './icon.svg?raw';",
      "import './text?raw';",
      "import './worker.js?worker';",
      "import './sprite#part';",
      'import(real);',
      '',
    ].join('\n'),
    'src/core/quoted.ts': `${String.raw`import './odd"name\nnext.js';`}\n`,
    'src/ui/legacy.ts': "import { oldFetch as load } from '../core/data.js';\nimport './unknown.js';\nexport const legacy = load;\n",
  });
  const mixed = commit('add unresolved modules and violations');

  const introduced = await audit(base, mixed);
  assert.equal(introduced.code, 1);
  assert.equal(introduced.report.status, 'fail');
  assert.deepEqual(introduced.notices, [
    notice('src/core/forms.ts:1:1', './missing'),
    notice('src/core/forms.ts:2:1', './types.js'),
    notice('src/core/forms.ts:3:1', './named.ts'),
    notice('src/core/forms.ts:4:1', './star.mjs'),
    notice('src/core/forms.ts:5:1', '../absent/index.cjs'),
    notice('src/core/forms.ts:6:1', './legacy.cts'),
    notice('src/core/forms.ts:7:27', './lazy.tsx'),
    notice('src/core/forms.ts:8:18', './common.jsx'),
    notice('src/core/forms.ts:8:51', './common.jsx'),
    notice('src/core/forms.ts:9:14', './shape.mts'),
    notice('src/core/forms.ts:10:1', '.'),
    notice('src/core/forms.ts:11:1', '..'),
    notice('src/core/forms.ts:12:1', '../../../outside.js'),
    notice('src/core/forms.ts:13:1', './missing'),
    notice('src/core/leak.ts:2:1', './absent.js'),
    notice('src/core/page.jsx:1:1', './gone.js'),
    notice('src/core/quoted.ts:1:1', './odd"name\nnext.js'),
    notice('src/ui/legacy.ts:2:1', './unknown.js'),
  ]);
  assert.ok(introduced.text.includes(String.raw`"./odd\"name\nnext.js"`));
  assert.deepEqual(introduced.report.findings.map(({ ruleId, file, line, introduced: added }) => [ruleId, file, line, added]), [
    ['architecture/forbidden-edge', 'src/core/leak.ts', 1, true],
    ['architecture/retired-import', 'src/ui/legacy.ts', 1, true],
  ]);
  const edits = [['src/ui/legacy.ts', 'oldFetch as load', 'fetchData as load']];
  assert.deepEqual(introduced.report.migrationPreview.map(({ file, oldText, newText }) => [file, oldText, newText]), edits);
  assert.deepEqual(introduced.report.modules.map(({ id, dependsOn }) => [id, dependsOn]), [['core', ['ui']], ['ui', ['core']]]);
  assert.equal(introduced.report.sourceFiles, 9);
  assert.ok(introduced.report.proposals.some(({ kind, file, line, column }) =>
    kind === 'unreferenced-export' && file === 'src/core/data.ts' && line === 2 && column === 14));
  assert.deepEqual(await audit(base, mixed), introduced);

  write({
    'src/core/absent.ts': 'const absent = 1;\n',
    'src/core/forms.ts': "import './missing';\n",
    'src/core/quoted.ts': 'const quoted = 1;\n',
    'src/ui/legacy.ts': "import { oldFetch as load } from '../core/data.js';\nexport const legacy = load;\n",
  });
  const remaining = await audit(mixed, commit('repair and remove unresolved modules'));
  assert.equal(remaining.code, 0);
  assert.equal(remaining.report.status, 'pass');
  assert.deepEqual(remaining.notices, [
    notice('src/core/forms.ts:1:1', './missing'),
    notice('src/core/page.jsx:1:1', './gone.js'),
  ]);
  assert.deepEqual(remaining.report.findings.map(({ ruleId, file, line, introduced: added }) => [ruleId, file, line, added]), [
    ['architecture/forbidden-edge', 'src/core/leak.ts', 1, false],
    ['architecture/retired-import', 'src/ui/legacy.ts', 1, false],
  ]);
  assert.deepEqual(remaining.report.migrationPreview.map(({ file, oldText, newText }) => [file, oldText, newText]), edits);
});
