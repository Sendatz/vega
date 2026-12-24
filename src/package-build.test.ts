import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const root = '/repo';
const readProjectFile = (name: string): string => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');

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

const absolute = (files: readonly string[]): string[] => files.map((file) => `${root}/${file}`).toSorted();
const candidates = absolute([...shipped, ...testOnly, ...outside]);

function directoryEntries(directory: string): { readonly files: string[]; readonly directories: string[] } {
  const prefix = `${directory}/`;
  const files = new Set<string>();
  const directories = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate.startsWith(prefix)) continue;
    const [name, ...rest] = candidate.slice(prefix.length).split('/');
    if (name !== undefined) (rest.length === 0 ? files : directories).add(name);
  }
  return { files: [...files], directories: [...directories] };
}

function parseConfig(name: string): ts.ParsedCommandLine {
  const configs = new Map(['tsconfig.json', 'tsconfig.pack.json'].map((file) => [`${root}/${file}`, readProjectFile(file)]));
  const host: ts.ParseConfigFileHost = {
    useCaseSensitiveFileNames: true,
    getCurrentDirectory: () => root,
    fileExists: (path) => configs.has(path),
    readFile: (path) => configs.get(path),
    readDirectory: (directory, extensions, excludes, includes, depth) => {
      const matchFiles: unknown = Reflect.get(ts, 'matchFiles');
      assert.ok(typeof matchFiles === 'function', 'installed TypeScript must provide its config file matcher');
      const matched: unknown = Reflect.apply(matchFiles, undefined, [
        directory, extensions, excludes, includes, true, root, depth, directoryEntries, (path: string) => path,
      ]);
      assert.ok(Array.isArray(matched));
      return matched.map(String);
    },
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
      assert.fail(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
    },
  };
  const parsed = ts.getParsedCommandLineOfConfigFile(`${root}/${name}`, undefined, host);
  assert.ok(parsed !== undefined);
  assert.deepEqual(parsed.errors.map((error) => ts.flattenDiagnosticMessageText(error.messageText, '\n')), []);
  return parsed;
}

test('the development build compiles shipped modules and every test module', () => {
  assert.deepEqual(parseConfig('tsconfig.json').fileNames.toSorted(), absolute([...shipped, ...testOnly]));
});

test('the package build compiles every shipped module and no test module', () => {
  assert.deepEqual(parseConfig('tsconfig.pack.json').fileNames.toSorted(), absolute(shipped));
});

test('the package build keeps every development compiler option', () => {
  const full = parseConfig('tsconfig.json').options;
  const pack = parseConfig('tsconfig.pack.json').options;
  assert.equal(pack.strict, true);
  assert.deepEqual({ ...pack, configFilePath: undefined }, { ...full, configFilePath: undefined });
});

test('the package build differs from the development build only in its compiler project', () => {
  const manifest: unknown = JSON.parse(readProjectFile('package.json'));
  assert.ok(typeof manifest === 'object' && manifest !== null && 'scripts' in manifest);
  const { scripts } = manifest;
  assert.ok(typeof scripts === 'object' && scripts !== null && 'build' in scripts && 'build:pack' in scripts);
  const { build, 'build:pack': pack } = scripts;
  assert.ok(typeof build === 'string' && typeof pack === 'string');
  const steps = build.split(' && ');
  assert.ok(steps.includes('tsc'));
  assert.deepEqual(pack.split(' && '), steps.map((step) => step === 'tsc' ? 'tsc -p tsconfig.pack.json' : step));
});
