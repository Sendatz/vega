import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { initCommittedGitRepo } from '../cli-test-runner.test.fixture.js';
import { tryCommitAllLooseSync, tryResolveLooseHeadSync } from './git.js';
import { withAmbientEnv } from './signing-env.js';
import { extractModuleImportFacts, selectAffectedTestUnits } from './test-impact.js';

const isolatedGitEnv: NodeJS.ProcessEnv = {
  PATH: `${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};

const selectAffected = (arg: Parameters<typeof selectAffectedTestUnits>[0]) =>
  withAmbientEnv(isolatedGitEnv, () => selectAffectedTestUnits(arg));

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

  const cleanImpact = await selectAffected({ worktreeRoot: repo });
  assert.equal(cleanImpact.mode, 'empty');
  assert.deepEqual(cleanImpact.selectedUnits, []);

  await writeFile(join(repo, 'src/shared/math.ts'), 'export const add = (a: number, b: number) => a + b + 0;\n');
  const transitive = await selectAffected({ worktreeRoot: repo });
  assert.equal(transitive.mode, 'subset');
  assert.deepEqual(transitive.selectedUnits, ['src/calc.test.ts']);
  assert.deepEqual(transitive.reasons['src/calc.test.ts'], ['depends-on:src/shared/math.ts']);

  await writeFile(join(repo, 'src/calc.test.fixture.ts'), 'import { add } from "./barrel.js";\nexport const runAdd = () => add(10, 20);\n');
  const fixtureEdit = await selectAffected({ worktreeRoot: repo });
  assert.equal(fixtureEdit.mode, 'subset');
  assert.deepEqual(fixtureEdit.selectedUnits, ['src/calc.test.ts']);

  await unlink(join(repo, 'src/legacy.ts'));
  await writeFile(join(repo, 'src/legacy.test.ts'), 'export const migrated = true;\n');
  const committedSha = withAmbientEnv(isolatedGitEnv, () => tryCommitAllLooseSync(repo, { message: 'Delete legacy.ts and update test' }));
  assert.ok(committedSha !== undefined);

  const sinceBase = await selectAffected({ worktreeRoot: repo, baseRef: baseSha });
  assert.equal(sinceBase.mode, 'subset');
  assert.deepEqual(sinceBase.selectedUnits, ['src/calc.test.ts', 'src/legacy.test.ts']);
});
