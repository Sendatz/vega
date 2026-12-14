import assert from 'node:assert/strict';
import test from 'node:test';
import { exportOrigins, suppliesReplacement } from './architecture-export-origins.js';
import { collectSnapshotFacts } from './architecture-facts.js';

const valueAndType = { runtime: true, type: true };
const typeOnly = { runtime: false, type: true };

function snapshot(declaration: string, subject: string) {
  return collectSnapshotFacts(new Map([
    ['src/a.ts', declaration],
    ['src/b.ts', subject],
    ['src/barrel.ts', "export { default as Current } from './b.js';"],
  ]));
}

function assertSupplies(declaration: string, subject: string, expected: { runtime: boolean; type: boolean }): void {
  const facts = snapshot(declaration, subject);
  for (const [file, name] of [['src/b.ts', 'default'], ['src/barrel.ts', 'Current']] as const) {
    assert.deepEqual({
      runtime: suppliesReplacement(facts, file, name, false),
      type: suppliesReplacement(facts, file, name, true),
    }, expected, `${declaration} | ${subject} | ${file}`);
  }
}

function assertInEitherOrder(declaration: string, importLine: string, local: string, expected: { runtime: boolean; type: boolean }): void {
  assertSupplies(declaration, `${importLine} export default ${local};`, expected);
  assertSupplies(declaration, `export default ${local}; ${importLine}`, expected);
}

const namedImports = [
  ["import { Foo } from './a.js';", 'Foo'],
  ["import { Foo as Bar } from './a.js';", 'Bar'],
] as const;
const defaultImports = [
  ["import Foo from './a.js';", 'Foo'],
  ["import Bar from './a.js';", 'Bar'],
  ["import { default as Bar } from './a.js';", 'Bar'],
] as const;
const explicitTypeImports = [
  ["import type { Foo as Bar } from './a.js';", 'Bar'],
  ["import { type Foo as Bar } from './a.js';", 'Bar'],
] as const;
const explicitTypeDefaultImports = [
  ["import type Bar from './a.js';", 'Bar'],
  ["import { type default as Bar } from './a.js';", 'Bar'],
] as const;

test('a default assignment of an imported class supplies a value and a type', () => {
  for (const [line, local] of namedImports) assertInEitherOrder('export class Foo {}', line, local, valueAndType);
  for (const [line, local] of defaultImports) assertInEitherOrder('export default class Foo {}', line, local, valueAndType);
});

test('a default assignment of an imported interface supplies only a type', () => {
  for (const [line, local] of namedImports) assertInEitherOrder('export interface Foo {}', line, local, typeOnly);
  for (const [line, local] of defaultImports) assertInEitherOrder('export default interface Foo {}', line, local, typeOnly);
});

test('a default assignment of an explicit type import supplies only a type', () => {
  for (const [line, local] of explicitTypeImports) assertInEitherOrder('export class Foo {}', line, local, typeOnly);
  for (const [line, local] of explicitTypeDefaultImports) {
    assertInEitherOrder('export default class Foo {}', line, local, typeOnly);
  }
});

test('a default assignment of an import shares the origin of the imported declaration', () => {
  const facts = snapshot('export class Foo {}', "import { Foo as Bar } from './a.js'; export default Bar;");
  assert.deepEqual(exportOrigins(facts, 'src/b.ts', 'default', false), exportOrigins(facts, 'src/a.ts', 'Foo', false));
});

test('a local value keeps the default assignment when a type import shares its name', () => {
  for (const local of ['const Bar = 1;', 'class Bar {}', 'function Bar() {}', 'enum Bar {}', 'if (true) { var Bar = 1; }']) {
    for (const [line] of explicitTypeImports) {
      assertSupplies('export interface Foo {}', `${line} ${local} export default Bar;`, valueAndType);
    }
    assertSupplies('export interface Foo {}', `import { Foo as Bar } from './a.js'; ${local} export default Bar;`, valueAndType);
  }
});

test('default expressions that are not named or default imports keep their own identity', () => {
  for (const subject of [
    "import * as Bar from './a.js'; export default Bar;",
    "import type * as Types from './a.js'; const Bar = 1; export default Bar;",
    "import { Foo } from './a.js'; export default new Foo();",
    "import { Foo } from './a.js'; export default Foo.prototype;",
    'const Bar = 1; export default Bar;',
  ]) {
    const facts = snapshot('export class Foo {}', subject);
    assert.deepEqual([...exportOrigins(facts, 'src/b.ts', 'default', false)], ['src/b.ts\0local\0default'], subject);
    const assignment = facts.get('src/b.ts')?.exports.get('default');
    assert.equal(assignment?.local, undefined, subject);
  }
});

test('repeated default assignments of an import still compete', () => {
  assertSupplies('export class Foo {}', "import { Foo } from './a.js'; export default Foo; export default Foo;", {
    runtime: false, type: false,
  });
});

test('a default assignment of an explicit type import from a missing source supplies only a type', () => {
  for (const line of [
    "import type { Foo as Bar } from './missing.js';",
    "import { type Foo as Bar } from './missing.js';",
    "import type Bar from './missing.js';",
    "import { type default as Bar } from './missing.js';",
  ]) {
    assertInEitherOrder('export class Foo {}', line, 'Bar', typeOnly);
    assertSupplies('export class Foo {}', `${line} namespace Bar { export interface Info {} } export default Bar;`, typeOnly);
  }
});

test('an erased namespace sharing an imported name does not hide the import', () => {
  for (const namespace of [
    'namespace Bar { export interface Info {} }',
    'declare namespace Bar { const info: number; }',
  ]) {
    assertInEitherOrder(
      'export interface Foo {}', `import { Foo as Bar } from './a.js'; ${namespace}`, 'Bar', typeOnly,
    );
    assertInEitherOrder('export class Foo {}', `import { Foo as Bar } from './a.js'; ${namespace}`, 'Bar', valueAndType);
  }
});

test('a live namespace or local value keeps the default assignment over an import', () => {
  for (const local of ['namespace Bar { export const info = 1; }', 'const Bar = 1;']) {
    for (const specifier of ['./a.js', './missing.js']) {
      assertSupplies('export interface Foo {}', `import type { Foo as Bar } from '${specifier}'; ${local} export default Bar;`, valueAndType);
    }
  }
});

test('repeated default assignments of a type import or beside an erased namespace still compete', () => {
  for (const prefix of [
    "import type { Foo as Bar } from './missing.js';",
    "import { Foo as Bar } from './a.js'; namespace Bar { export interface Info {} }",
  ]) {
    assertSupplies('export class Foo {}', `${prefix} export default Bar; export default Bar;`, { runtime: false, type: false });
  }
});

const competing = { runtime: false, type: false };

test('a default assignment competes with every other default site', () => {
  for (const [line, other] of [
    ["import { Foo as Bar } from './a.js';", 'export default interface Bar {}'],
    ["import type { Foo as Bar } from './missing.js';", 'export default interface Bar {}'],
    ["import { Foo as Bar } from './a.js';", 'export { Bar as default };'],
    ["import type { Foo as Bar } from './missing.js';", 'export { Bar as default };'],
    ["import type Bar from './missing.js';", 'export type { Bar as default };'],
    ["import { Foo as Bar } from './a.js';", "export { Foo as default } from './a.js';"],
    ["import { Foo as Bar } from './a.js';", 'export default class Other {}'],
  ] as const) {
    assertSupplies('export class Foo {}', `${line} export default Bar; ${other}`, competing);
    assertSupplies('export class Foo {}', `${other} export default Bar; ${line}`, competing);
  }
});

test('an ordinary external default assignment stays distinct from a specifier sharing a local type name', () => {
  for (const declaration of ['interface Factory { id: number }', 'type Factory = { id: number };']) {
    const facts = collectSnapshotFacts(new Map([
      ['lib/shared.ts', `import { Factory } from 'external'; ${declaration} export default Factory; export { Factory };`],
      ['lib/left.ts', "export type { default as after } from './shared.js';"],
      ['lib/right.ts', "export type { Factory as after } from './shared.js';"],
      ['lib/index.ts', "export type * from './left.js'; export type * from './right.js';"],
    ]));
    assert.equal(suppliesReplacement(facts, 'lib/index.ts', 'after', true), false, declaration);
  }
});

test('an ordinary external default assignment keeps its own identity', () => {
  for (const line of ["import { Foo as Bar } from 'external';", "import Bar from '@scope/external';"]) {
    const facts = snapshot('export class Foo {}', `${line} export default Bar;`);
    assert.equal(facts.get('src/b.ts')?.exports.get('default')?.local, undefined, line);
    assert.deepEqual([...exportOrigins(facts, 'src/b.ts', 'default', false)], ['src/b.ts\0local\0default'], line);
  }
});

test('an explicit external type import keeps the default assignment type-only', () => {
  for (const line of ["import type { Foo as Bar } from 'external';", "import { type default as Bar } from 'external';"]) {
    assertInEitherOrder('export class Foo {}', line, 'Bar', typeOnly);
  }
});

function sharedNameSnapshot(body: string) {
  return collectSnapshotFacts(new Map([
    ['lib/present.ts', 'export interface Factory { id: number }'],
    ['lib/shared.ts', body],
    ['lib/left.ts', "export type { default as after } from './shared.js';"],
    ['lib/right.ts', "export type { Factory as after } from './shared.js';"],
    ['lib/index.ts', "export type * from './left.js'; export type * from './right.js';"],
  ]));
}

function assertSharedName(line: string, shared: boolean): void {
  const assignment = 'export default Factory; export { Factory };';
  for (const body of [`${line} ${assignment}`, `${assignment} ${line}`]) {
    const facts = sharedNameSnapshot(body);
    assert.equal(suppliesReplacement(facts, 'lib/index.ts', 'after', true), shared, body);
    assert.equal(exportOrigins(facts, 'lib/index.ts', 'after', true).size, shared ? 1 : 2, body);
    assert.equal(suppliesReplacement(facts, 'lib/shared.ts', 'default', true), true, body);
  }
}

test('a resolved import gives the default assignment and a specifier of the same name one origin', () => {
  for (const line of [
    "import { Factory } from './present.js';",
    "import type { Factory } from './present.js';",
  ]) assertSharedName(line, true);
});

test('an unresolved import keeps the default assignment distinct from a specifier of the same name', () => {
  for (const source of ['./missing.js', 'external']) {
    for (const line of [
      `import { Factory } from '${source}';`,
      `import Factory from '${source}';`,
      `import type { Factory } from '${source}';`,
      `import type Factory from '${source}';`,
    ]) assertSharedName(line, false);
  }
});

test('conflicting imports of one name do not select an origin by their order', () => {
  const present = "import { Factory } from './present.js';";
  const missing = "import { Factory } from './missing.js';";
  for (const lines of [`${present} ${missing}`, `${missing} ${present}`]) assertSharedName(lines, false);
});
