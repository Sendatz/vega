import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import ts from 'typescript';
import { ArchitecturePolicyError, analyzeArchitectureSnapshot, parseArchitecturePolicy } from '../core/architecture-audit.js';
import { runArchitectureAudit } from './architecture.js';

const policyInput = {
  modules: [
    { id: 'core', root: 'src/core', allow: [] },
    { id: 'ui', root: 'src/ui', allow: ['core'] },
  ],
  retired: [{ module: 'core', export: 'oldFetch', replacement: 'fetchData' }],
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' }).trim();
}

function commit(root: string, files: Record<string, string>, message: string): string {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', message);
  return git(root, 'rev-parse', 'HEAD');
}

function repo(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'svega-architecture-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, 'init', '-q', '-b', 'main');
  return root;
}

const coreFiles = {
  'src/core/data.ts': 'export function fetchData(): number { return 1; }\nexport function oldFetch(): number { return 1; }\n',
  'src/ui/view.ts': "import { fetchData } from '../core/data.js';\nexport const view = fetchData();\n",
};

test('policy parser accepts the nearest valid manifest and rejects ambiguous input', () => {
  assert.deepEqual(parseArchitecturePolicy(policyInput), policyInput);
  const invalid: unknown[] = [
    null,
    [],
    { modules: policyInput.modules },
    { ...policyInput, extra: true },
    { ...policyInput, modules: [{ id: 'a', root: 'src', allow: [], extra: 1 }] },
    { ...policyInput, modules: [...policyInput.modules, { id: 'core', root: 'other', allow: [] }] },
    { ...policyInput, modules: [...policyInput.modules, { id: 'x', root: 'src/core', allow: [] }] },
    { ...policyInput, modules: [{ id: 'core', root: 'src/core/', allow: [] }] },
    { ...policyInput, modules: [{ id: 'core', root: '../core', allow: [] }] },
    { ...policyInput, modules: [{ id: 'core', root: 'src/core', allow: ['missing'] }] },
    { ...policyInput, modules: [{ id: 'core', root: 'src/core', allow: ['core'] }] },
    { ...policyInput, retired: [{ module: 'nope', export: 'a', replacement: 'b' }] },
    { ...policyInput, retired: [{ module: 'core', export: 'a', replacement: 'a' }] },
    { ...policyInput, retired: [policyInput.retired[0], policyInput.retired[0]] },
    JSON.parse('{"modules":[],"retired":[],"__proto__":{"x":1}}'),
  ];
  for (const input of invalid) {
    assert.throws(() => parseArchitecturePolicy(input), ArchitecturePolicyError, JSON.stringify(input));
  }
});

test('audit blocks edges and retired imports introduced between real git commits and passes the nearest valid head', async (t) => {
  const root = repo(t);
  const policy = parseArchitecturePolicy(policyInput);
  const baseSha = commit(root, coreFiles, 'base');
  const before = readdirSync(root).sort();

  const invalidSha = commit(root, {
    'src/core/leak.ts': "import { view } from '../ui/view.js';\nexport const leak = view;\n",
    'src/ui/legacy.ts': "import { oldFetch as load } from '../core/data.js';\nexport const legacy = load();\n",
  }, 'invalid');
  const invalid = await runArchitectureAudit({ repoRoot: root, baseSha, headSha: invalidSha, policy });
  assert.equal(invalid.status, 'fail');
  assert.deepEqual(invalid.blocking.map((finding) => [finding.ruleId, finding.file, finding.line]), [
    ['architecture/forbidden-edge', 'src/core/leak.ts', 1],
    ['architecture/retired-import', 'src/ui/legacy.ts', 1],
  ]);
  assert.deepEqual(invalid.migrationPreview.map((edit) => [edit.file, edit.oldText, edit.newText]), [
    ['src/ui/legacy.ts', 'oldFetch as load', 'fetchData as load'],
  ]);
  assert.deepEqual(invalid.modules.map((entry) => [entry.id, entry.dependsOn]), [['core', ['ui']], ['ui', ['core']]]);

  const validSha = commit(root, {
    'src/core/leak.ts': 'export const leak = 1;\n',
    'src/ui/legacy.ts': "import { fetchData as load } from '../core/data.js';\nexport const legacy = load();\n",
  }, 'nearest valid');
  const valid = await runArchitectureAudit({ repoRoot: root, baseSha, headSha: validSha, policy });
  assert.equal(valid.status, 'pass');
  assert.deepEqual(valid.blocking, []);
  assert.deepEqual(readdirSync(root).sort(), before);
  assert.equal(git(root, 'status', '--porcelain'), '');
});

test('audit ratchets: violations already present at base do not block', async (t) => {
  const root = repo(t);
  const policy = parseArchitecturePolicy(policyInput);
  const baseSha = commit(root, {
    ...coreFiles,
    'src/core/leak.ts': "import { view } from '../ui/view.js';\nexport const leak = view;\n",
  }, 'base with violation');
  const headSha = commit(root, { 'src/core/other.ts': 'export const other = 2;\n' }, 'unrelated');
  const result = await runArchitectureAudit({ repoRoot: root, baseSha, headSha, policy });
  assert.equal(result.status, 'pass');
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0]?.introduced, false);
});

test('module ownership respects path boundaries', () => {
  const policy = parseArchitecturePolicy(policyInput);
  const report = analyzeArchitectureSnapshot(new Map([
    ['src/core/a.ts', 'export const a = 1;\n'],
    ['src/core-extra/b.ts', "import { a } from '../core/a.js';\nexport const b = a;\n"],
    ['src/ui/c.ts', "import { a } from '../core/a.js';\nexport const c = a;\n"],
  ]), policy);
  assert.deepEqual(report.findings, []);
  assert.deepEqual(report.modules.map((entry) => [entry.id, entry.files]), [['core', 1], ['ui', 1]]);
});

test('retired imports are found through reexports and keep caller names', () => {
  const policy = parseArchitecturePolicy(policyInput);
  const report = analyzeArchitectureSnapshot(new Map([
    ['src/core/data.ts', 'export const fetchData = 1;\nexport const oldFetch = 2;\n'],
    ['src/core/index.ts', "export * from './data.js';\n"],
    ['src/ui/barrel.ts', "export { oldFetch } from '../core/index.js';\n"],
    ['src/ui/a.ts', "import { oldFetch } from '../core/index.js';\nexport const a = oldFetch;\n"],
    ['src/ui/b.ts', "import { type oldFetch as T } from '../core/data.js';\nexport type B = T;\n"],
  ]), policy);
  assert.deepEqual(report.migrationPreview.map((edit) => [edit.file, edit.newText]), [
    ['src/ui/a.ts', 'fetchData as oldFetch'],
    ['src/ui/b.ts', 'type fetchData as T'],
    ['src/ui/barrel.ts', 'fetchData as oldFetch'],
  ]);
  const source = "import { oldFetch } from '../core/index.js';\n";
  const edit = report.migrationPreview.find((candidate) => candidate.file === 'src/ui/a.ts');
  assert.equal(source.slice(0, edit?.start) + edit?.newText + source.slice(edit?.end), "import { fetchData as oldFetch } from '../core/index.js';\n");
});

test('proposals cover unreferenced exports, duplicate functions and invalid state candidates', () => {
  const policy = parseArchitecturePolicy({ modules: [], retired: [] });
  const body = (name: string): string => `export function ${name}(items: number[], limit: number): number {
  let total = 0;
  for (const item of items) {
    if (item > limit) { total += item * 2; } else { total += item; }
    if (total > 1000) { total = 1000; }
  }
  const adjusted = total > limit ? total - limit : total + limit;
  return adjusted % 7 === 0 ? adjusted / 7 : adjusted;
}
`;
  const report = analyzeArchitectureSnapshot(new Map([
    ['src/a.ts', `${body('sumA')}export interface Request { isLoading: boolean; isError: boolean; data?: string }\n`],
    ['src/b.ts', body('sumB')],
    ['src/main.ts', "import { sumA } from './a.js';\nexport const main = sumA([1], 2);\n"],
  ]), policy);
  const kinds = report.proposals.map((proposal) => [proposal.kind, proposal.file, proposal.message.split(' ').slice(0, 2).join(' ')]);
  assert.deepEqual(kinds, [
    ['duplicate-function', 'src/a.ts', 'Function "sumA"'],
    ['invalid-state-candidate', 'src/a.ts', 'Interface Request'],
    ['unreferenced-export', 'src/a.ts', 'Export "Request"'],
    ['unreferenced-export', 'src/b.ts', 'Export "sumB"'],
    ['unreferenced-export', 'src/main.ts', 'Export "main"'],
  ]);
  assert.deepEqual(report.proposals[0]?.relatedLocations, ['src/a.ts:1 sumA', 'src/b.ts:1 sumB']);
});

test('audit analyzes a tracked source one byte past 1 MiB like one at 1 MiB', async (t) => {
  const root = repo(t);
  const policy = parseArchitecturePolicy(policyInput);
  const baseSha = commit(root, coreFiles, 'base');
  const forbidden = "export { view } from '../ui/view.js';\n";

  for (const bytes of [1024 * 1024, 1024 * 1024 + 1]) {
    const headSha = commit(root, { 'src/core/large.ts': forbidden + ' '.repeat(bytes - forbidden.length) }, `${bytes} bytes`);
    const result = await runArchitectureAudit({ repoRoot: root, baseSha, headSha, policy });
    assert.equal(result.status, 'fail', `${bytes} bytes`);
    assert.deepEqual(result.blocking.map((finding) => finding.ruleId), ['architecture/forbidden-edge'], `${bytes} bytes`);
  }
});

test('inline import types are one dependency edge: forbidden fails and permitted passes', () => {
  const policy = parseArchitecturePolicy(policyInput);
  const audit = (file: string, text: string) => analyzeArchitectureSnapshot(new Map([
    ['src/core/data.ts', 'export type Data = number;\n'],
    ['src/ui/view.ts', 'export type View = number;\n'],
    [file, text],
  ]), policy);

  const forbidden = audit('src/core/uses.ts', "export type T = import('../ui/view.js').View;\n");
  assert.deepEqual(forbidden.findings.map((finding) => [finding.ruleId, finding.file, finding.line]), [
    ['architecture/forbidden-edge', 'src/core/uses.ts', 1],
  ]);
  const permitted = audit('src/ui/uses.ts', "export type T = import('../core/data.js').Data;\n");
  assert.deepEqual(permitted.findings, []);
  assert.deepEqual(permitted.modules.map((entry) => [entry.id, entry.dependsOn]), [['core', []], ['ui', ['core']]]);
});

test('a retired public reexport imported under an alias is blocked and its replacement passes', () => {
  const policy = parseArchitecturePolicy({
    modules: [
      { id: 'impl', root: 'src/impl', allow: [] },
      { id: 'api', root: 'src/api', allow: ['impl'] },
      { id: 'view', root: 'src/view', allow: ['api'] },
    ],
    retired: [{ module: 'api', export: 'legacyApi', replacement: 'modernApi' }],
  });
  const audit = (imported: string) => analyzeArchitectureSnapshot(new Map([
    ['src/impl/types.ts', 'export const shared = 3;\n'],
    ['src/api/index.ts', "export { shared as legacyApi, shared as modernApi } from '../impl/types.js';\n"],
    ['src/view/use.ts', `import { ${imported} as value } from '../api/index.js';\nexport const myValue = value;\n`],
  ]), policy);

  const retired = audit('legacyApi');
  assert.deepEqual(retired.findings.map((finding) => [finding.ruleId, finding.file]), [['architecture/retired-import', 'src/view/use.ts']]);
  assert.deepEqual(retired.migrationPreview.map((edit) => edit.newText), ['modernApi as value']);
  assert.deepEqual(audit('modernApi').findings, []);
});

test('previewing a multiline type import changes only the imported name', () => {
  const source = "import { type\n oldFetch as Local } from '../core/data.js';\nexport type B = Local;\n";
  const report = analyzeArchitectureSnapshot(new Map([
    ['src/core/data.ts', 'export type oldFetch = number;\nexport type fetchData = number;\n'],
    ['src/ui/multiline.ts', source],
  ]), parseArchitecturePolicy(policyInput));
  const edit = report.migrationPreview[0];
  const preview = source.slice(0, edit?.start) + edit?.newText + source.slice(edit?.end);
  const statement = ts.createSourceFile('multiline.ts', preview, ts.ScriptTarget.Latest).statements[0];
  assert.ok(statement !== undefined && ts.isImportDeclaration(statement));
  const bindings = statement.importClause?.namedBindings;
  assert.ok(bindings !== undefined && ts.isNamedImports(bindings));
  assert.deepEqual(
    bindings.elements.map((element) => [element.isTypeOnly, element.propertyName?.text, element.name.text]),
    [[true, 'fetchData', 'Local']],
  );
});

test('a retired name is blocked through wildcard public reexports and the adjacent name passes', () => {
  const policy = parseArchitecturePolicy({
    modules: [
      { id: 'impl', root: 'src/impl', allow: [] },
      { id: 'api', root: 'src/api', allow: ['impl'] },
      { id: 'view', root: 'src/view', allow: ['api'] },
    ],
    retired: [{ module: 'api', export: 'legacy', replacement: 'modern' }],
  });
  const audit = (imported: string) => analyzeArchitectureSnapshot(new Map([
    ['src/impl/source.ts', 'export const legacy = 1, modern = 2;\n'],
    ['src/api/index.ts', "export * from './barrel.js';\n"],
    ['src/api/barrel.ts', "export * from './index.js';\nexport * from '../impl/source.js';\n"],
    ['src/view/use.ts', `import { ${imported} as read } from '../api/index.js';\nexport const value = read;\n`],
  ]), policy);

  const retired = audit('legacy');
  assert.deepEqual(retired.findings.map((finding) => [finding.ruleId, finding.file]), [['architecture/retired-import', 'src/view/use.ts']]);
  assert.deepEqual(retired.migrationPreview.map((edit) => [edit.oldText, edit.newText]), [['legacy as read', 'modern as read']]);
  assert.deepEqual(audit('modern').findings, []);
});

test('a dynamic import with options is the same edge as without them', () => {
  const policy = parseArchitecturePolicy(policyInput);
  const edges = (file: string, text: string) => analyzeArchitectureSnapshot(new Map([
    ['src/core/data.ts', 'export const data = 1;\n'],
    ['src/ui/view.ts', 'export const view = 1;\n'],
    [file, text],
  ]), policy).findings.map((finding) => [finding.ruleId, finding.file, finding.line]);

  assert.deepEqual(edges('src/core/load.ts', "export const load = () => import('../ui/view.js', {});\n"), [
    ['architecture/forbidden-edge', 'src/core/load.ts', 1],
  ]);
  assert.deepEqual(edges('src/core/load.ts', "export const load = () => import('./data.js', {});\n"), []);
  assert.deepEqual(edges('src/core/load.ts', "export const load = () => require('../ui/view.js', {});\n"), []);
});

test('a tracked declaration file is a dependency target under TypeScript extension substitution', async (t) => {
  const root = repo(t);
  const policy = parseArchitecturePolicy(policyInput);
  const declaration = 'export type Mode = string;\n';
  const uses = (specifier: string): string => `import type { Mode } from '${specifier}';\nexport type Local = Mode;\n`;
  const baseSha = commit(root, {
    'src/ui/a.d.ts': declaration,
    'src/ui/b.d.mts': declaration,
    'src/ui/c.d.cts': declaration,
    'src/ui/d/index.d.ts': declaration,
    'src/core/a.d.ts': declaration,
  }, 'declarations');
  const headSha = commit(root, {
    'src/core/js.ts': uses('../ui/a.js'),
    'src/core/mjs.ts': uses('../ui/b.mjs'),
    'src/core/cjs.ts': uses('../ui/c.cjs'),
    'src/core/bare.ts': uses('../ui/a'),
    'src/core/directory.ts': uses('../ui/d'),
    'src/ui/permitted.ts': uses('../core/a.js'),
  }, 'imports');

  const result = await runArchitectureAudit({ repoRoot: root, baseSha, headSha, policy });
  assert.deepEqual(result.blocking.map((finding) => [finding.ruleId, finding.file]), [
    ['architecture/forbidden-edge', 'src/core/bare.ts'],
    ['architecture/forbidden-edge', 'src/core/cjs.ts'],
    ['architecture/forbidden-edge', 'src/core/directory.ts'],
    ['architecture/forbidden-edge', 'src/core/js.ts'],
    ['architecture/forbidden-edge', 'src/core/mjs.ts'],
  ]);
});

test('dot and directory specifiers resolve to the tracked index, including the repository root', () => {
  const policy = parseArchitecturePolicy({
    modules: [
      { id: 'entry', root: 'index.js', allow: [] },
      { id: 'lib', root: 'lib/index.js', allow: [] },
      { id: 'app', root: 'app', allow: [] },
      { id: 'root-use', root: 'a.cjs', allow: [] },
      { id: 'lib-use', root: 'lib/a.cjs', allow: [] },
      { id: 'lib-deep', root: 'lib/deep', allow: [] },
    ],
    retired: [],
  });
  const edges = (file: string, specifier: string) => analyzeArchitectureSnapshot(new Map([
    ['index.js', 'module.exports = 1;\n'],
    ['lib/index.js', 'module.exports = 2;\n'],
    [file, `module.exports = require('${specifier}');\n`],
  ]), policy).findings.map((finding) => [finding.ruleId, finding.file]);

  for (const [file, specifier] of [
    ['app/a.cjs', '..'],
    ['app/a.cjs', '../'],
    ['app/a.cjs', '../index.js'],
    ['app/deep/a.cjs', '../..'],
    ['app/a.cjs', '../lib'],
    ['lib/deep/a.cjs', '..'],
    ['lib/a.cjs', '.'],
    ['lib/a.cjs', './'],
    ['a.cjs', '.'],
    ['a.cjs', './'],
    ['a.cjs', './index.js'],
  ] as const) {
    assert.deepEqual(edges(file, specifier), [['architecture/forbidden-edge', file]], `${file} ${specifier}`);
  }
  assert.deepEqual(edges('app/a.cjs', '.'), []);
  assert.deepEqual(edges('app/a.cjs', '../..'), []);
});

test('relative specifiers substitute extensions the way TypeScript does', () => {
  const targets = ['m.ts', 'm.mts', 'c.ts', 'c.cts', 'r.ts', 'r.tsx', 'd.js', 'd.d.ts'];
  const policy = parseArchitecturePolicy({
    modules: [
      { id: 'use', root: 'use', allow: [] },
      ...targets.map((file) => ({ id: file, root: `lib/${file}`, allow: [] })),
    ],
    retired: [],
  });
  const target = (specifier: string) => analyzeArchitectureSnapshot(new Map([
    ...targets.map((file): [string, string] => [`lib/${file}`, 'export {};\n']),
    ['use/a.ts', `import '${specifier}';\n`],
  ]), policy).modules.find((entry) => entry.id === 'use')?.dependsOn;

  assert.deepEqual(target('../lib/m.mjs'), ['m.mts']);
  assert.deepEqual(target('../lib/c.cjs'), ['c.cts']);
  assert.deepEqual(target('../lib/r.js'), ['r.ts']);
  assert.deepEqual(target('../lib/r.jsx'), ['r.tsx']);
  assert.deepEqual(target('../lib/d.js'), ['d.d.ts']);
  assert.deepEqual(target('../lib/m'), ['m.ts']);
});

test('a migration edit is offered only when the replacement names exactly one binding', () => {
  const policy = parseArchitecturePolicy({
    modules: [{ id: 'lib', root: 'lib', allow: [] }, { id: 'app', root: 'app', allow: ['lib'] }],
    retired: [{ module: 'lib', export: 'before', replacement: 'after' }],
  });
  const audit = (barrel: string, extra: Record<string, string> = {}) => analyzeArchitectureSnapshot(new Map(Object.entries({
    'lib/first.js': 'export const before = 1, after = 2;\n',
    'lib/second.js': 'export const after = 3;\n',
    'lib/index.js': barrel,
    ...extra,
    'app/use.js': "import { before } from '../lib/index.js';\nexport const value = before;\n",
  })), policy);
  const offered = (barrel: string, extra: Record<string, string> = {}): string[] => {
    const report = audit(barrel, extra);
    assert.deepEqual(report.findings.map((finding) => [finding.ruleId, finding.file]), [['architecture/retired-import', 'app/use.js']], barrel);
    return report.migrationPreview.map((edit) => edit.newText);
  };
  const edit = ['after as before'];
  const first = "export * from './first.js';\n";
  const both = `${first}export * from './second.js';\n`;
  const sides = "export * from './left.js';\nexport * from './right.js';\n";

  assert.deepEqual(offered(both), []);
  assert.deepEqual(offered(`${first}export * from './nested.js';\n`, { 'lib/nested.js': "export * from './second.js';\n" }), []);
  assert.deepEqual(offered(`${both}export { after } from './first.js';\n`), edit);
  assert.deepEqual(offered(`${both}export const after = 4;\n`), edit);
  assert.deepEqual(offered(sides, { 'lib/left.js': first, 'lib/right.js': first }), edit);
  assert.deepEqual(offered(sides, {
    'lib/left.js': "export { before, after } from './first.js';\n",
    'lib/right.js': "import { after } from './first.js';\nexport { after };\n",
  }), edit);
  assert.deepEqual(offered(sides, {
    'lib/left.js': first,
    'lib/right.js': "import { after } from './second.js';\nexport { after };\n",
  }), []);
  assert.deepEqual(offered(sides, {
    'lib/left.js': `export * from './index.js';\n${first}`,
    'lib/right.js': "export * from './left.js';\n",
  }), edit);
  assert.deepEqual(offered(sides, {
    'lib/left.js': `export * from './index.js';\n${first}`,
    'lib/right.js': "export * from './second.js';\n",
  }), []);
});

test('a path segment that begins with two dots is inside the repository', () => {
  const policy = parseArchitecturePolicy({
    modules: [{ id: 'app', root: 'app', allow: [] }, { id: 'internal', root: '..internal', allow: [] }],
    retired: [],
  });
  const edges = (specifier: string) => analyzeArchitectureSnapshot(new Map([
    ['..internal/index.mjs', 'export const value = 1;\n'],
    ['app/a.mjs', `import '${specifier}';\n`],
  ]), policy).findings.map((finding) => [finding.ruleId, finding.file]);

  assert.deepEqual(edges('../..internal/index.mjs'), [['architecture/forbidden-edge', 'app/a.mjs']]);
  assert.deepEqual(edges('../../..internal/index.mjs'), []);
});

test('a namespace reexport is a different binding from a local of the same name', () => {
  const policy = parseArchitecturePolicy({
    modules: [{ id: 'lib', root: 'lib', allow: [] }, { id: 'app', root: 'app', allow: ['lib'] }],
    retired: [{ module: 'lib', export: 'before', replacement: 'after' }],
  });
  const offered = (left: string, right: string) => {
    const report = analyzeArchitectureSnapshot(new Map([
      ['lib/shared.mjs', "export * as api from './data.mjs';\nconst api = 0;\nexport { api as local };\n"],
      ['lib/data.mjs', 'export const version = 1;\n'],
      ['lib/left.mjs', left],
      ['lib/right.mjs', right],
      ['lib/index.mjs', "export const before = 1;\nexport * from './left.mjs';\nexport * from './right.mjs';\n"],
      ['app/use.mjs', "import { before } from '../lib/index.mjs';\n"],
    ]), policy);
    assert.deepEqual(report.findings.map((finding) => finding.ruleId), ['architecture/retired-import']);
    return report.migrationPreview.map((edit) => edit.newText);
  };
  const namespace = "export { api as after } from './shared.mjs';\n";
  const local = "export { local as after } from './shared.mjs';\n";
  const direct = "export * as after from './data.mjs';\n";

  assert.deepEqual(offered(namespace, local), []);
  assert.deepEqual(offered(direct, direct), []);
  assert.deepEqual(offered(namespace, namespace), ['after as before']);
});

test('a named default declaration and its local name are one binding', () => {
  const policy = parseArchitecturePolicy({
    modules: [{ id: 'lib', root: 'lib', allow: [] }, { id: 'app', root: 'app', allow: ['lib'] }],
    retired: [{ module: 'lib', export: 'before', replacement: 'after' }],
  });
  const offered = (shared: string) => {
    const report = analyzeArchitectureSnapshot(new Map([
      ['lib/shared.mjs', shared],
      ['lib/left.mjs', "export { default as after } from './shared.mjs';\n"],
      ['lib/right.mjs', "export { Factory as after } from './shared.mjs';\n"],
      ['lib/index.mjs', "export const before = 1;\nexport * from './left.mjs';\nexport * from './right.mjs';\n"],
      ['app/use.mjs', "import { before } from '../lib/index.mjs';\n"],
    ]), policy);
    assert.deepEqual(report.findings.map((finding) => finding.ruleId), ['architecture/retired-import']);
    return report.migrationPreview.map((edit) => edit.newText);
  };

  assert.deepEqual(offered('export default function Factory() {}\nexport { Factory };\n'), ['after as before']);
  assert.deepEqual(offered('export default class Factory {}\nexport { Factory };\n'), ['after as before']);
  assert.deepEqual(offered('export default function () {}\nexport const Factory = 1;\n'), []);
  assert.deepEqual(offered('export default class {}\nexport const Factory = 1;\n'), []);
  assert.deepEqual(offered('function Factory() {}\nexport default Factory;\nexport { Factory };\n'), []);
});

test('a named default interface and its local name are one type binding', () => {
  const policy = parseArchitecturePolicy({
    modules: [{ id: 'lib', root: 'lib', allow: [] }, { id: 'app', root: 'app', allow: ['lib'] }],
    retired: [{ module: 'lib', export: 'before', replacement: 'after' }],
  });
  const offered = (
    shared: string,
    consumer = "import type { before as local } from '../lib/index.js';\nexport type Use = local;\n",
  ) => {
    const report = analyzeArchitectureSnapshot(new Map([
      ['lib/shared.ts', shared],
      ['lib/left.ts', "export type { default as after } from './shared.js';\n"],
      ['lib/right.ts', "export type { Factory as after } from './shared.js';\n"],
      ['lib/index.ts', "export interface before { id: number }\nexport type * from './left.js';\nexport type * from './right.js';\n"],
      ['app/use.ts', consumer],
    ]), policy);
    assert.deepEqual(report.findings.map((finding) => finding.ruleId), ['architecture/retired-import']);
    return report.migrationPreview.map((edit) => edit.newText);
  };

  assert.deepEqual(offered('export default interface Factory { id: number }\nexport type { Factory };\n'), ['after as local']);
  assert.deepEqual(offered('export default interface Other { id: number }\nexport interface Factory { id: number }\n'), []);
  assert.deepEqual(offered('export default interface Factory { id: number }\nconst Factory = 1;\nexport { Factory };\n'), []);
  for (const declaration of ['interface Factory { id: number }', 'type Factory = { id: number };']) {
    assert.deepEqual(offered(`${declaration}\nexport default Factory;\nexport type { Factory };\n`), ['after as local']);
    assert.deepEqual(offered(`export default Factory;\n${declaration}\nexport type { Factory };\n`), ['after as local']);
    assert.deepEqual(offered(`${declaration}\nexport default (Factory);\nexport type { Factory };\n`), []);
    assert.deepEqual(offered(`${declaration}\nconst Factory = 1;\nexport default Factory;\nexport { Factory };\n`), []);
    assert.deepEqual(offered(`import { Factory } from 'external';\n${declaration}\nexport default Factory;\nexport { Factory };\n`), []);
    assert.deepEqual(offered(`import Factory = Other.Factory;\n${declaration}\nexport default Factory;\nexport { Factory };\n`), []);
  }
  assert.deepEqual(offered('interface Other { id: number }\nexport default Other;\nexport interface Factory { id: number }\n'), []);
  assert.deepEqual(offered('const Factory = 1;\nexport default Factory;\nexport { Factory };\n'), []);
  const assigned = (statement: string) =>
    offered(`interface Factory { id: number }\n${statement}\nexport default Factory;\nexport type { Factory };\n`);
  for (const hoisted of [
    'if (true) { var Factory = 1; }',
    'for (var Factory = 0; Factory < 1; Factory++) {}',
    'for (const item of []) { try {} finally { var { Factory } = item; } }',
  ]) assert.deepEqual(assigned(hoisted), []);
  for (const scoped of [
    '{ let Factory = 1; }',
    '{ const Factory = 1; }',
    'function make() { var Factory = 1; }',
    'const make = () => { var Factory = 1; };',
    'class Maker { static { var Factory = 1; } }',
    'namespace Maker { export var Factory = 1; }',
  ]) assert.deepEqual(assigned(scoped), ['after as local']);
  for (const conflict of ['type Factory = string;', 'interface Factory { name: string }']) {
    assert.deepEqual(assigned(conflict), []);
  }
  const bare = 'interface Factory { id: number }\nexport default Factory;\nexport type { Factory };\n';
  assert.deepEqual(offered(bare, "import { type before as local } from '../lib/index.js';\nexport type Use = local;\n"), ['type after as local']);
  assert.deepEqual(offered(bare, "import { before as local } from '../lib/index.js';\nexport const use = local;\n"), []);
  for (const competing of [
    'export default interface Other { other: string }',
    'interface Other { other: string }\nexport default Other;',
    'interface Other { other: string }\nexport { Other as default };',
  ]) {
    assert.deepEqual(offered(`${competing}\n${bare}`), []);
    assert.deepEqual(offered(`${bare}${competing}\n`), []);
  }
});

test('competing explicit exports of the replacement name withhold the preview', () => {
  const policy = parseArchitecturePolicy({
    modules: [{ id: 'lib', root: 'lib', allow: [] }, { id: 'app', root: 'app', allow: ['lib'] }],
    retired: [{ module: 'lib', export: 'before', replacement: 'after' }],
  });
  const before = 'export interface before { id: number }\n';
  const offered = (files: Record<string, string>) => {
    const report = analyzeArchitectureSnapshot(new Map(Object.entries({
      ...files,
      'app/use.ts': "import type { before as local } from '../lib/index.js';\nexport type Use = local;\n",
    })), policy);
    assert.deepEqual(report.findings.map((finding) => [finding.file, finding.ruleId]), [['app/use.ts', 'architecture/retired-import']]);
    return report.migrationPreview.map((edit) => edit.newText);
  };
  const declarations = 'interface Factory { id: number }\ninterface Other { unrelated: string }\nexport default Factory;\n';
  const stars = ['left', 'right'].map((side) => `export type * from './${side}.js';\n`);
  const starred = (shared: string, order = stars) => offered({
    'lib/shared.ts': shared,
    'lib/left.ts': "export type { default as after } from './shared.js';\n",
    'lib/right.ts': "export type { Factory as after } from './shared.js';\n",
    'lib/index.ts': `${before}${order.join('')}`,
  });
  const forwarded = (shared: string) => offered({
    'lib/shared.ts': shared,
    'lib/middle.ts': "export type { Factory as after } from './shared.js';\n",
    'lib/index.ts': `${before}export type { after } from './middle.js';\n`,
  });
  const named = 'export type { Factory };\n';
  const competing = 'export type { Other as Factory };\n';

  for (const shared of [`${declarations}${competing}${named}`, `${declarations}${named}${competing}`]) {
    assert.deepEqual(starred(shared), [], shared);
    assert.deepEqual(starred(shared, [...stars].reverse()), [], shared);
    assert.deepEqual(forwarded(shared), [], shared);
  }
  assert.deepEqual(starred(`${declarations}${named}`), ['after as local']);
  assert.deepEqual(forwarded(`${declarations}${named}`), ['after as local']);
  assert.deepEqual(starred(`${declarations}${named}${named}`), ['after as local']);
  assert.deepEqual(forwarded(`${declarations}${named}`.replace('export default Factory;', 'export default Factory;\nexport default Other;')), ['after as local']);
  assert.deepEqual(offered({
    'lib/shared.ts': `${declarations}export default Other;\n`,
    'lib/index.ts': `${before}export type { default as after } from './shared.js';\n`,
  }), []);

  const direct = (bindings: string) => offered({
    'lib/data.ts': 'export interface Data { id: number }\n',
    'lib/more.ts': 'export interface Data { id: number }\n',
    'lib/index.ts': `${before}${bindings}`,
  });
  const locals = 'interface after { id: number }\ninterface Other { unrelated: string }\n';
  assert.deepEqual(direct(`${locals}export type { Other as after };\nexport type { after };\n`), []);
  assert.deepEqual(direct(`${locals}export type { after };\nexport type { Other as after };\n`), []);
  assert.deepEqual(direct("export * as after from './data.js';\nexport * as after from './more.js';\n"), []);
  assert.deepEqual(direct("export * as after from './data.js';\n"), ['after as local']);
  assert.deepEqual(direct('export interface after { id: number }\nexport interface after { name: string }\n'), ['after as local']);
  assert.deepEqual(direct('export function after(value: string): void;\nexport function after(value: number): void;\nexport function after() {}\n'), ['after as local']);
  assert.deepEqual(direct("export type { Data as after } from './data.js';\nexport type { Data as after } from './data.js';\n"), ['after as local']);
});

test('a competing binding without a provable origin still withholds the preview', () => {
  const policy = parseArchitecturePolicy({
    modules: [{ id: 'lib', root: 'lib', allow: [] }, { id: 'app', root: 'app', allow: ['lib'] }],
    retired: [{ module: 'lib', export: 'before', replacement: 'after' }],
  });
  const before = 'export interface before { id: number }\n';
  const offered = (files: Record<string, string>) => {
    const report = analyzeArchitectureSnapshot(new Map(Object.entries({
      'lib/types.d.ts': 'interface Other { unrelated: string }\nexport type Marker = 1;\n',
      'lib/data.ts': 'export interface Data { id: number }\n',
      ...files,
      'app/use.ts': "import type { before as local } from '../lib/index.js';\nexport type Use = local;\n",
    })), policy);
    assert.deepEqual(report.findings.map((finding) => [finding.file, finding.ruleId]), [['app/use.ts', 'architecture/retired-import']]);
    return report.migrationPreview.map((edit) => edit.newText);
  };
  const routes = (shared: string) => {
    const stars = ['left', 'right'].map((side) => `export type * from './${side}.js';\n`);
    const arms = {
      'lib/shared.ts': shared,
      'lib/left.ts': "export type { Data as after } from './data.js';\n",
      'lib/right.ts': "export type { Factory as after } from './shared.js';\n",
    };
    return [
      offered({ ...arms, 'lib/index.ts': `${before}export type { Factory as after } from './shared.js';\n` }),
      offered({ ...arms, 'lib/index.ts': `${before}export type { after } from './right.js';\n` }),
      offered({ ...arms, 'lib/index.ts': `${before}export type * from './right.js';\n` }),
      offered({ ...arms, 'lib/right.ts': arms['lib/left.ts'], 'lib/left.ts': arms['lib/right.ts'], 'lib/index.ts': `${before}${stars.join('')}` }),
      offered({ ...arms, 'lib/index.ts': `${before}${stars.join('')}` }),
    ];
  };
  const factory = 'interface Factory { id: number }\n';
  const named = 'export type { Factory };\n';
  const rivals = [
    "import type { Other } from './types.js';\nexport type { Other as Factory };\n",
    "export type { Other as Factory };\nimport type { Other } from './types.js';\n",
    "import type { Absent } from './data.js';\nexport type { Absent as Factory };\n",
    "export type { Other as Factory } from './types.js';\n",
    "export type { Absent as Factory } from './data.js';\n",
    "export type { Other as Factory } from './missing.js';\n",
    "export type { Other as Factory } from 'package';\n",
  ];
  for (const rival of rivals) {
    for (const shared of [`${factory}${rival}${named}`, `${factory}${named}${rival}`]) {
      assert.deepEqual(routes(shared), [[], [], [], [], []], shared);
    }
  }
  const unresolved = "export type { A as after } from './missing.js';\nexport type { B as after } from './missing.js';\n";
  assert.deepEqual(offered({ 'lib/index.ts': `${before}${unresolved}export type * from './good.js';\n`, 'lib/good.ts': 'export interface after { id: number }\n' }), []);

  const single = (index: string) => offered({ 'lib/index.ts': `${before}${index}` });
  assert.deepEqual(routes(`${factory}${named}${named}`).slice(0, 3), [['after as local'], ['after as local'], ['after as local']]);
  assert.deepEqual(single("import type { Data } from './data.js';\nexport type { Data as after };\nexport type { Data as after } from './data.js';\n"), ['after as local']);
  assert.deepEqual(single('export default interface after { id: number }\nexport default class after {}\nexport { after };\n'), ['after as local']);
  assert.deepEqual(offered({
    'lib/merged.ts': 'export default interface Merged { id: number }\nexport default class Merged {}\n',
    'lib/index.ts': `${before}export type { default as after } from './merged.js';\n`,
  }), ['after as local']);
});

test('a bare specifier spelled like a resolved path is a competing binding', () => {
  const policy = parseArchitecturePolicy({
    modules: [{ id: 'lib', root: 'lib', allow: [] }, { id: 'app', root: 'app', allow: ['lib'] }],
    retired: [{ module: 'lib', export: 'before', replacement: 'after' }],
  });
  const offered = (bindings: string[], barrel: string[]) => {
    const report = analyzeArchitectureSnapshot(new Map(Object.entries({
      'lib/provider.js': 'export class Factory { id = 1; }\n',
      'lib/shared.ts': bindings.join(''),
      'lib/forward.ts': "export type { Factory as after } from './shared.js';\n",
      'lib/good.ts': "export type { Factory as after } from './provider.js';\n",
      'lib/index.ts': `export interface before { id: number }\n${barrel.join('')}`,
      'app/use.ts': "import type { before as local } from '../lib/index.js';\nexport type Use = local['id'];\n",
    })), policy);
    assert.deepEqual(report.findings.map((finding) => [finding.file, finding.ruleId]), [['app/use.ts', 'architecture/retired-import']]);
    return report.migrationPreview.map((edit) => edit.newText);
  };
  const relative = "export type { Factory } from './provider.js';\n";
  const bare = "export type { Factory } from 'lib/provider.js';\n";
  const named = ["export type { Factory as after } from './shared.js';\n"];
  const stars = ["export type * from './good.js';\n", "export type * from './forward.js';\n"];
  for (const barrel of [named, stars, [...stars].reverse()]) {
    assert.deepEqual(offered([bare, relative], barrel), []);
    assert.deepEqual(offered([relative, bare], barrel), []);
    assert.deepEqual(offered([relative], barrel), ['after as local']);
  }
});
