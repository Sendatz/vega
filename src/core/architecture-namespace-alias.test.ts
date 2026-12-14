import assert from 'node:assert/strict';
import test from 'node:test';
import { suppliesReplacement } from './architecture-export-origins.js';
import { collectSnapshotFacts } from './architecture-facts.js';

const typeOnly = { runtime: false, type: true };
const valueAndType = { runtime: true, type: true };

function assertSupplies(source: string, name: string, expected: { runtime: boolean; type: boolean }): void {
  const facts = collectSnapshotFacts(new Map([
    ['src/subject.ts', source],
    ['src/barrel.ts', `export { ${name} as Forwarded } from './subject.js';`],
    ['src/relay.ts', `import { ${name} as Renamed } from './subject.js'; export default Renamed;`],
  ]));
  for (const [file, exported] of [
    ['src/subject.ts', name], ['src/barrel.ts', 'Forwarded'], ['src/relay.ts', 'default'],
  ] as const) {
    assert.deepEqual({
      runtime: suppliesReplacement(facts, file, exported, false),
      type: suppliesReplacement(facts, file, exported, true),
    }, expected, `${file} | ${source}`);
  }
}

const root = 'namespace Root { export interface Shape {} export class Model {} }';
const alias = 'import Current = Root.Shape;';
const intl = 'declare namespace Intl { class DateTimeFormat {} interface DateTimeFormatOptions {} }';

for (const [statement, name] of [
  ['export default Current;', 'default'],
  ['export { Current as default };', 'default'],
  ['export { Current as Modern };', 'Modern'],
] as const) {
  for (const keyword of ['import', 'export import']) {
    test(`${keyword} keeps an ambient class assignment for ${statement}`, () => {
      assertSupplies(`${intl} ${keyword} Current = Intl.DateTimeFormat; ${statement}`, name, valueAndType);
      assertSupplies(`${intl} ${keyword} Current = Intl.DateTimeFormatOptions; ${statement}`, name, typeOnly);
    });

    test(`${keyword} follows the selected namespace member in either order for ${statement}`, () => {
      for (const [member, expected] of [['Model', valueAndType], ['Shape', typeOnly]] as const) {
        const declaration = `${keyword} Current = Root.${member};`;
        assertSupplies(`${root} ${declaration} ${statement}`, name, expected);
        assertSupplies(`${statement} ${declaration} ${root}`, name, expected);
      }
    });
  }
}

test('a same-named concrete binding still supplies a value alongside an erased alias', () => {
  for (const value of ['const Current = 1;', 'if (true) { var Current = 1; }']) {
    assertSupplies(`${root} ${alias} ${value} export default Current;`, 'default', valueAndType);
    assertSupplies(`${root} ${value} ${alias} export { Current };`, 'Current', valueAndType);
  }
  assertSupplies(`${root} ${alias} namespace Current {} export { Current };`, 'Current', typeOnly);
});

test('unresolved and external aliases keep their existing runtime supply', () => {
  for (const target of ['Root.Missing', 'Unknown.Shape', "require('./external.js')"]) {
    assertSupplies(`${root} import Current = ${target}; export default Current;`, 'default', valueAndType);
  }
});

test('a bare export import of an interface does not add a named replacement', () => {
  assertSupplies(`${root} export ${alias}`, 'Current', { runtime: false, type: false });
});

test('a bare export import of a local class supplies its type and value through a barrel', () => {
  assertSupplies(`${root} export import Current = Root.Model;`, 'Current', valueAndType);
});

test('a bare alias requires an exported, qualified namespace value for a named replacement', () => {
  for (const source of [
    `${root} import Current = Root.Model;`,
    `${root} export import type Current = Root.Model;`,
    `${root} export import Current = Root;`,
    `${intl} export import Current = Intl.DateTimeFormat;`,
    `${root} export import Current = Root.Missing;`,
    `${root} export import Current = Unknown.Model;`,
    'namespace Root { export interface Model {} } export import Current = Root.Model;',
    'namespace Root { class Model {} } export import Current = Root.Model;',
    "export import Current = require('./external.js');",
  ]) {
    assertSupplies(source, 'Current', { runtime: false, type: false });
  }
});
