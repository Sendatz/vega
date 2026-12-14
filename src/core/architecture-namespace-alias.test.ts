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
  ]));
  for (const [file, exported] of [['src/subject.ts', name], ['src/barrel.ts', 'Forwarded']] as const) {
    assert.deepEqual({
      runtime: suppliesReplacement(facts, file, exported, false),
      type: suppliesReplacement(facts, file, exported, true),
    }, expected, `${file} | ${source}`);
  }
}

const root = 'namespace Root { export interface Shape {} export class Model {} }';
const alias = 'import Current = Root.Shape;';

for (const [statement, name] of [
  ['export default Current;', 'default'],
  ['export { Current as default };', 'default'],
  ['export { Current as Modern };', 'Modern'],
] as const) {
  test(`a local namespace alias follows the selected member in either order for ${statement}`, () => {
    for (const [member, expected] of [['Model', valueAndType], ['Shape', typeOnly]] as const) {
      const declaration = `import Current = Root.${member};`;
      assertSupplies(`${root} ${declaration} ${statement}`, name, expected);
      assertSupplies(`${statement} ${declaration} ${root}`, name, expected);
    }
  });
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

test('export import declarations retain their existing export behavior', () => {
  const source = `${root} export import Current = Root.Shape;`;
  assertSupplies(source, 'Current', { runtime: false, type: false });
  assertSupplies(`${source} export default Current;`, 'default', valueAndType);
});
