import assert from 'node:assert/strict';
import test from 'node:test';
import { ownedPathsOverlap, partitionTaskWaves } from './task-wave-planner.js';

const rows: readonly (readonly [string, readonly string[], readonly string[], boolean])[] = [
  ['O1 different files', ['src/a.ts'], ['src/b.ts'], false],
  ['O2 the same file', ['src/a.ts'], ['src/a.ts'], true],
  ['O3 a directory covers a file inside it', ['src'], ['src/a.ts'], true],
  ['O4 a file inside a directory, reversed', ['src/a.ts'], ['src'], true],
  ['O5 a name prefix is not a directory', ['src/a'], ['src/ab.ts'], false],
  ['O6 paths that differ only in case', ['SRC/A.ts'], ['src/a.ts'], true],
  ['O7 a leading ./ is ignored', ['./src/a.ts'], ['src/a.ts'], true],
  ['O8 backslashes are separators', ['src\\a.ts'], ['src/a.ts'], true],
  ['O9 no paths on the left claims everything', [], ['x.ts'], true],
  ['O10 no paths on the right claims everything', ['x.ts'], [], true],
  ['O11 no paths on both sides', [], [], true],
  ['O12 a parent segment cannot be placed', ['../x.ts'], ['y.ts'], true],
  ['O13 an absolute path cannot be placed', ['/abs/x.ts'], ['y.ts'], true],
  ['O14 any pair in two lists', ['a.ts', 'b'], ['c.ts', 'b/x.ts'], true],
  ['O15 composed and decomposed accents', ['caf\u00e9.ts'], ['cafe\u0301.ts'], true],
  ['O16 several disjoint files', ['a.ts', 'b.ts'], ['c.ts', 'd/e.ts'], false],
  ['O17 a drive letter cannot be placed', ['C:/x.ts'], ['y.ts'], true],
];

for (const [name, left, right, expected] of rows) {
  test(name, () => {
    assert.equal(ownedPathsOverlap(Object.freeze([...left]), Object.freeze([...right])), expected);
    assert.equal(ownedPathsOverlap(right, left), expected);
  });
}

test('O18 agrees with the wave planner for every row', () => {
  for (const [name, left, right, expected] of rows) {
    const waves = partitionTaskWaves([{ id: 'one', paths: left }, { id: 'two', paths: right }]);
    assert.equal(waves.length === 2, expected, name);
  }
});
