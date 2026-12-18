import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { initCommittedGitRepo } from '../cli-test-runner.test.fixture.js';
import { tryCommitAllLooseSync, tryResolveLooseHeadSync } from './git.js';
import { extractModuleImportFacts, selectAffectedTestUnits } from './test-impact.js';

async function createImpactFixture(t: TestContext, files: Readonly<Record<string, string>>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'svega-test-impact-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  await mkdir(repo);
  initCommittedGitRepo(repo, files, 'Initial impact graph');
  const baseSha = tryResolveLooseHeadSync(repo);
  assert.ok(baseSha !== undefined);
  return { root, repo, baseSha };
}

test('extractModuleImportFacts captures static imports, re-exports, literal dynamic imports, and flags non-literal dynamic imports', () => {
  const clean = extractModuleImportFacts('src/index.ts', [
    'import { a } from "./a.js";',
    'export * from "./b.js";',
    'export type T = import("./c.js").Shape;',
    'const lazy = () => import("./d.js");',
    'const req = require("./e.cjs");',
    'const workerUrl = new URL("./worker.mjs", import.meta.url);',
  ].join('\n'));
  assert.equal(clean.hasDynamicImport, false);
  assert.deepEqual(clean.specifiers, ['./a.js', './b.js', './c.js', './d.js', './e.cjs', './worker.mjs']);

  const dynamicImport = extractModuleImportFacts('src/loader.ts', 'export const load = (p: string) => import(p);\n');
  assert.equal(dynamicImport.hasDynamicImport, true);

  const dynamicRequire = extractModuleImportFacts('src/cjs.ts', 'export const load = (p: string) => require(p);\n');
  assert.equal(dynamicRequire.hasDynamicImport, true);
});

test('selectAffectedTestUnits computes exact transitive reverse closure across barrels, fixtures, tsconfig paths, and deletions', async (t) => {
  const { repo, baseSha } = await createImpactFixture(t, {
    'package.json': JSON.stringify({ name: 'impact-fixture', type: 'module' }),
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        baseUrl: '.',
        paths: {
          '@shared/*': ['src/shared/*'],
        },
      },
    }),
    'src/shared/math.ts': 'export const add = (a: number, b: number) => a + b;\n',
    'src/barrel.ts': 'export * from "@shared/math";\n',
    'src/calc.test.fixture.ts': 'import { add } from "./barrel.js";\nexport const runAdd = () => add(2, 3);\n',
    'src/calc.test.ts': 'import { runAdd } from "./calc.test.fixture.js";\nvoid runAdd();\n',
    'src/legacy.ts': 'export const legacy = 1;\n',
    'src/legacy.test.ts': 'import { legacy } from "./legacy.js";\nvoid legacy;\n',
    'src/unrelated.ts': 'export const greet = () => "hi";\n',
    'src/unrelated.test.ts': 'import { greet } from "./unrelated.js";\nvoid greet();\n',
  });

  const cleanImpact = await selectAffectedTestUnits({ worktreeRoot: repo });
  assert.equal(cleanImpact.mode, 'empty');
  assert.deepEqual(cleanImpact.selectedUnits, []);

  await writeFile(join(repo, 'src/shared/math.ts'), 'export const add = (a: number, b: number) => a + b + 0;\n');
  const transitive = await selectAffectedTestUnits({ worktreeRoot: repo });
  assert.equal(transitive.mode, 'subset');
  assert.deepEqual(transitive.selectedUnits, ['src/calc.test.ts']);
  assert.deepEqual(transitive.reasons['src/calc.test.ts'], ['depends-on:src/shared/math.ts']);

  await writeFile(join(repo, 'src/calc.test.fixture.ts'), 'import { add } from "./barrel.js";\nexport const runAdd = () => add(10, 20);\n');
  const fixtureEdit = await selectAffectedTestUnits({ worktreeRoot: repo });
  assert.equal(fixtureEdit.mode, 'subset');
  assert.deepEqual(fixtureEdit.selectedUnits, ['src/calc.test.ts']);

  await unlink(join(repo, 'src/legacy.ts'));
  await writeFile(join(repo, 'src/legacy.test.ts'), 'export const migrated = true;\n');
  const committedSha = tryCommitAllLooseSync(repo, { message: 'Delete legacy.ts and update test' });
  if (committedSha === undefined) {
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'Delete legacy.ts and update test'], { cwd: repo });
  }

  const sinceBase = await selectAffectedTestUnits({ worktreeRoot: repo, baseRef: baseSha });
  assert.equal(sinceBase.mode, 'subset');
  assert.deepEqual(sinceBase.selectedUnits, ['src/calc.test.ts', 'src/legacy.test.ts']);
});

test('selectAffectedTestUnits widens to full suite when known edits mix with config changes, dynamic imports, or broken specifiers', async (t) => {
  const { repo } = await createImpactFixture(t, {
    'package.json': JSON.stringify({ name: 'widen-fixture', type: 'module' }),
    'src/a.ts': 'export const a = 1;\n',
    'src/a.test.ts': 'import { a } from "./a.js";\nvoid a;\n',
    'src/b.ts': 'export const b = 2;\n',
    'src/b.test.ts': 'import { b } from "./b.js";\nvoid b;\n',
  });

  await writeFile(join(repo, 'src/a.ts'), 'export const a = 10;\n');
  await writeFile(join(repo, 'package.json'), JSON.stringify({ name: 'widen-fixture', type: 'module', version: '1.0.1' }));
  const mixedConfig = await selectAffectedTestUnits({ worktreeRoot: repo });
  assert.equal(mixedConfig.mode, 'widened-full');
  assert.equal(mixedConfig.widenedReason, 'non-module-change:package.json');
  assert.deepEqual(mixedConfig.selectedUnits, ['src/a.test.ts', 'src/b.test.ts']);

  await writeFile(join(repo, 'package.json'), JSON.stringify({ name: 'widen-fixture', type: 'module' }));
  execFileSync('git', ['checkout', '--', 'package.json'], { cwd: repo });

  await writeFile(join(repo, 'src/b.ts'), 'export const load = (name: string) => import(name);\n');
  const withDynamic = await selectAffectedTestUnits({ worktreeRoot: repo });
  assert.equal(withDynamic.mode, 'widened-full');
  assert.equal(withDynamic.widenedReason, 'dynamic-import:src/b.ts');
  assert.deepEqual(withDynamic.selectedUnits, ['src/a.test.ts', 'src/b.test.ts']);

  await writeFile(join(repo, 'src/b.ts'), 'import { ghost } from "./does-not-exist.js";\nexport const b = ghost;\n');
  const withUnresolved = await selectAffectedTestUnits({ worktreeRoot: repo });
  assert.equal(withUnresolved.mode, 'widened-full');
  assert.equal(withUnresolved.widenedReason, 'unresolved-import:src/b.ts:./does-not-exist.js');
  assert.deepEqual(withUnresolved.selectedUnits, ['src/a.test.ts', 'src/b.test.ts']);
});
