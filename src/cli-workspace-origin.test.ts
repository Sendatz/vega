import assert from 'node:assert/strict';
import fs, { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import type { GateReport } from './types.js';

const asserted = 'export const size = (value?: string): number => value!.length;\n';

test('full check keeps inferred workspace roots for the whole call and reads a new declaration on the next call', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-workspace-origin-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const manifest = join(repo, 'package.json');
  mkdirSync(home);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ATTR_NOSYSTEM: '1',
    NODE_OPTIONS: '',
  };
  initCommittedGitRepo(repo, {
    'package.json': '{"private":true,"devDependencies":{"typescript":"6.0.0"}}\n',
    'lib/size.ts': asserted,
    'src/size.ts': asserted,
  }, 'Add sources without workspaces');

  const realRead = fs.readFileSync;
  let declareWorkspace = true;
  t.mock.method(fs, 'readFileSync', (...args: unknown[]) => {
    const contents: unknown = Reflect.apply(realRead, fs, args);
    if (declareWorkspace && resolve(String(args[0])) === manifest) {
      declareWorkspace = false;
      writeFileSync(manifest, '{"private":true,"workspaces":["src"],"devDependencies":{"typescript":"6.0.0"}}\n');
    }
    return contents;
  });
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  syncBuiltinESMExports();

  const policyFindingFiles = async () => {
    const result = await runCliInProcess(
      ['check', '--full', '--base', 'HEAD', '--json', '--cwd', repo, '--home', home],
      { cwd: repo, env },
    );
    const report: GateReport = JSON.parse(result.stdout);
    return report.checks.filter(({ tool }) => tool === 'policy')
      .flatMap(({ blocking }) => blocking.map(({ file }) => file)).sort();
  };

  assert.deepEqual(await policyFindingFiles(), ['lib/size.ts', 'src/size.ts']);
  assert.deepEqual(await policyFindingFiles(), ['src/size.ts']);
});

test('full check keeps the first pnpm workspace selection when the declaration changes in either direction', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-pnpm-origin-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const workspaceFile = join(repo, 'pnpm-workspace.yaml');
  const undeclared = 'onlyBuiltDependencies: []\n';
  const declared = 'packages:\n  - app\n  - pages\n';
  mkdirSync(home);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ATTR_NOSYSTEM: '1',
    NODE_OPTIONS: '',
  };
  initCommittedGitRepo(repo, {
    'package.json': '{"private":true,"devDependencies":{"typescript":"6.0.0"}}\n',
    'pnpm-workspace.yaml': undeclared,
    'app/size.ts': asserted,
    'lib/size.ts': asserted,
    'pages/size.ts': asserted,
  }, 'Add sources with pnpm settings');

  const realRead = fs.readFileSync;
  let replacement: string | undefined;
  t.mock.method(fs, 'readFileSync', (...args: unknown[]) => {
    const contents: unknown = Reflect.apply(realRead, fs, args);
    if (replacement !== undefined && resolve(String(args[0])) === workspaceFile) {
      const next = replacement;
      replacement = undefined;
      writeFileSync(workspaceFile, next);
    }
    return contents;
  });
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  syncBuiltinESMExports();

  const policyFindingFiles = async (changeAfterFirstRead?: string) => {
    replacement = changeAfterFirstRead;
    const result = await runCliInProcess(
      ['check', '--full', '--base', 'HEAD', '--json', '--cwd', repo, '--home', home],
      { cwd: repo, env },
    );
    assert.equal(replacement, undefined);
    const report: GateReport = JSON.parse(result.stdout);
    return report.checks.filter(({ tool }) => tool === 'policy')
      .flatMap(({ blocking }) => blocking.map(({ file }) => file)).sort();
  };

  const wholeProject = ['app/size.ts', 'lib/size.ts', 'pages/size.ts'];
  const declaredOnly = ['app/size.ts', 'pages/size.ts'];
  assert.deepEqual(await policyFindingFiles(declared), wholeProject);
  assert.deepEqual(await policyFindingFiles(), declaredOnly);
  assert.deepEqual(await policyFindingFiles(undeclared), declaredOnly);
  assert.deepEqual(await policyFindingFiles(), wholeProject);
});
