import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import test, { type TestContext } from 'node:test';
import ts from 'typescript';

const projectFile = (name: string): URL => new URL(`../${name}`, import.meta.url);

const shipped = [
  'src/cli.ts',
  'src/new-module.ts',
  'src/types.ts',
  'src/core/ambient.d.ts',
  'src/core/latest.ts',
  'src/core/test-budget.ts',
  'src/core/nested/deep/test.ts',
  'src/runners/failed-test-names.ts',
  'src/runners/test-evidence.ts',
];
const testOnly = [
  'src/cli.test.ts',
  'src/cli.test.fixture.ts',
  'src/new-module.test.ts',
  'src/core/ambient.test.d.ts',
  'src/core/test-budget.test.ts',
  'src/core/nested/new-module.test.helper.ts',
  'src/core/nested/deep/new-module.test.ts',
  'src/runners/repro-root.test.fixture.ts',
];
const outside = ['dist/cli.d.ts', 'node_modules/dependency/index.ts', 'scripts/tool.ts'];

function writeEmptyFiles(root: string, files: readonly string[]): void {
  for (const file of files) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '');
  }
}

function createProject(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'svega-package-build-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const config of ['tsconfig.json', 'tsconfig.pack.json']) copyFileSync(projectFile(config), join(root, config));
  writeEmptyFiles(root, [...shipped, ...testOnly, ...outside]);
  return root;
}

function parseConfig(root: string, name: string): ts.ParsedCommandLine {
  const parsed = ts.getParsedCommandLineOfConfigFile(join(root, name), undefined, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
      assert.fail(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
    },
  });
  assert.ok(parsed !== undefined);
  assert.deepEqual(parsed.errors.map((error) => ts.flattenDiagnosticMessageText(error.messageText, '\n')), []);
  return parsed;
}

const inputFiles = (root: string, name: string): string[] =>
  parseConfig(root, name).fileNames.map((file) => relative(root, file).replaceAll(sep, '/')).toSorted();

test('the development build compiles shipped modules and every test module', (t) => {
  assert.deepEqual(inputFiles(createProject(t), 'tsconfig.json'), [...shipped, ...testOnly].toSorted());
});

test('the package build compiles every shipped module and no test module', (t) => {
  assert.deepEqual(inputFiles(createProject(t), 'tsconfig.pack.json'), shipped.toSorted());
});

test('the package build keeps every development compiler option', (t) => {
  const root = createProject(t);
  const full = parseConfig(root, 'tsconfig.json').options;
  const pack = parseConfig(root, 'tsconfig.pack.json').options;
  assert.equal(pack.strict, true);
  assert.deepEqual({ ...pack, configFilePath: undefined }, { ...full, configFilePath: undefined });
});

test('packing clean or production-only output compiles only shipped modules', async (t) => {
  const { compilerArgs } = await import(projectFile('scripts/prepack.mjs').href);
  const root = createProject(t);
  rmSync(join(root, 'dist'), { recursive: true });
  assert.deepEqual(compilerArgs(root), ['-p', 'tsconfig.pack.json']);
  writeEmptyFiles(root, ['dist/cli.js', 'dist/core/test-budget.js', 'dist/core/nested/deep/test.js']);
  assert.deepEqual(compilerArgs(root), ['-p', 'tsconfig.pack.json']);
});

test('packing over built tests runs the full development build', async (t) => {
  const { compilerArgs } = await import(projectFile('scripts/prepack.mjs').href);
  for (const file of ['dist/cli.test.js', 'dist/core/nested/deep/new-module.test.js']) {
    const root = createProject(t);
    writeEmptyFiles(root, ['dist/cli.js', file]);
    assert.deepEqual(compilerArgs(root), [], file);
  }
});

test('the package build differs from the development build only in its compiler project', () => {
  const manifest: unknown = JSON.parse(readFileSync(projectFile('package.json'), 'utf8'));
  assert.ok(typeof manifest === 'object' && manifest !== null && 'scripts' in manifest);
  const { scripts } = manifest;
  assert.ok(typeof scripts === 'object' && scripts !== null && 'build' in scripts && 'build:pack' in scripts);
  const { build, 'build:pack': pack } = scripts;
  assert.ok(typeof build === 'string' && typeof pack === 'string');
  const steps = build.split(' && ');
  assert.ok(steps.includes('tsc'));
  assert.deepEqual(pack.split(' && '), steps.map((step) => step === 'tsc' ? 'node scripts/prepack.mjs' : step));
});
