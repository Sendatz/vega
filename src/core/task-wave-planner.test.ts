import assert from 'node:assert/strict';
import test from 'node:test';
import { partitionTaskWaves, type WaveTaskInput } from './task-wave-planner.js';

function waveIds(tasks: readonly WaveTaskInput[]): string[][] {
  return partitionTaskWaves(tasks).map((wave) => wave.tasks.map((task) => task.id));
}

test('disjoint files share one wave', () => {
  assert.deepEqual(waveIds([{ id: 'a', paths: ['src/a.ts'] }, { id: 'b', paths: ['src/b.ts'] }]), [['a', 'b']]);
});

test('an identical file splits tasks into two waves', () => {
  assert.deepEqual(waveIds([{ id: 'a', paths: ['src/a.ts'] }, { id: 'b', paths: ['src/a.ts'] }]), [['a'], ['b']]);
});

test('a directory prefix conflicts with a file inside it', () => {
  assert.deepEqual(waveIds([{ id: 'dir', paths: ['src/core/'] }, { id: 'file', paths: ['src/core/a.ts'] }]), [['dir'], ['file']]);
});

test('sibling directories share one wave', () => {
  assert.deepEqual(waveIds([{ id: 'core', paths: ['src/core/'] }, { id: 'runners', paths: ['src/runners/'] }]), [['core', 'runners']]);
});

test('an unscoped task runs alone while scoped tasks still pack together', () => {
  assert.deepEqual(
    waveIds([{ id: 'a', paths: ['src/a.ts'] }, { id: 'omitted' }, { id: 'empty', paths: [] }, { id: 'b', paths: ['src/b.ts'] }]),
    [['a', 'b'], ['omitted'], ['empty']],
  );
});

test('empty input yields no waves', () => {
  assert.deepEqual(partitionTaskWaves([]), []);
});

test('paths are normalized before comparison', () => {
  assert.deepEqual(waveIds([{ id: 'a', paths: ['./src/a.ts'] }, { id: 'b', paths: ['src/a.ts'] }]), [['a'], ['b']]);
});

test('a repository root path runs alone', () => {
  assert.deepEqual(waveIds([{ id: 'root', paths: ['./'] }, { id: 'file', paths: ['src/a.ts'] }]), [['root'], ['file']]);
});

test('dot segments and either separator name the same scope', () => {
  for (const alias of ['src/./shared.ts', 'src\\.\\shared.ts', './/src/.//shared.ts', 'src/shared.ts/.']) {
    assert.deepEqual(waveIds([{ id: 'a', paths: [alias] }, { id: 'b', paths: ['src/shared.ts'] }]), [['a'], ['b']], alias);
  }
  assert.deepEqual(waveIds([{ id: 'dir', paths: ['src/./core/.'] }, { id: 'file', paths: ['src//core/a.ts'] }]), [['dir'], ['file']]);
});

test('absolute paths and parent traversals run alone', () => {
  for (const unsafe of ['/repo/src/a.ts', 'C:\\repo\\a.ts', './C:/repo/a.ts', '\\\\host\\share', '..', '../repo/src/a.ts', 'lib/../src/a.ts']) {
    assert.deepEqual(waveIds([{ id: 'unsafe', paths: [unsafe] }, { id: 'file', paths: ['docs/a.md'] }]), [['unsafe'], ['file']], unsafe);
  }
});

test('scopes with distinct prefixes and dotted names still share a wave', () => {
  const paths = ['src/a.ts', 'lib/src/a.ts', '.src/a.ts', '..src/a.ts', 'src./a.ts'];
  assert.deepEqual(waveIds(paths.map((path) => ({ id: path, paths: [path] }))), [paths]);
});

test('a directory without a trailing slash conflicts with a file inside it', () => {
  assert.deepEqual(waveIds([{ id: 'dir', paths: ['src/core'] }, { id: 'file', paths: ['src/core/landing.ts'] }]), [['dir'], ['file']]);
  assert.deepEqual(waveIds([{ id: 'file', paths: ['src/core/landing.ts'] }, { id: 'dir', paths: ['src/core'] }]), [['file'], ['dir']]);
});

test('a directory does not conflict with a sibling sharing its name prefix', () => {
  assert.deepEqual(waveIds([{ id: 'core', paths: ['src/core'] }, { id: 'extra', paths: ['src/core-extra/a.ts'] }]), [['core', 'extra']]);
});

test('a dependent task runs in a later wave despite disjoint paths', () => {
  assert.deepEqual(waveIds([{ id: 'a', paths: ['src/a.ts'], dependsOn: ['b'] }, { id: 'b', paths: ['src/b.ts'] }]), [['b'], ['a']]);
});

test('a dependent task follows its latest dependency while unrelated tasks fill earlier waves', () => {
  assert.deepEqual(
    waveIds([
      { id: 'a', paths: ['src/a.ts'] },
      { id: 'b', paths: ['src/b.ts'], dependsOn: ['a'] },
      { id: 'c', paths: ['src/c.ts'], dependsOn: ['a', 'b'] },
      { id: 'd', paths: ['src/d.ts'] },
    ]),
    [['a', 'd'], ['b'], ['c']],
  );
});

test('an unscoped dependency and an unscoped dependent each run alone in order', () => {
  assert.deepEqual(
    waveIds([{ id: 'last', dependsOn: ['middle'] }, { id: 'middle', paths: ['src/a.ts'], dependsOn: ['first'] }, { id: 'first' }]),
    [['first'], ['middle'], ['last']],
  );
});

test('blank and duplicate ids throw', () => {
  assert.throws(() => partitionTaskWaves([{ id: '  ' }]), /blank/);
  assert.throws(() => partitionTaskWaves([{ id: 'a' }, { id: 'a' }]), /Duplicate task id: a/);
});

test('unknown, self, and cyclic dependencies throw', () => {
  assert.throws(() => partitionTaskWaves([{ id: 'a', dependsOn: ['missing'] }]), /unknown task: missing/);
  assert.throws(() => partitionTaskWaves([{ id: 'a', dependsOn: ['a'] }]), /depends on itself/);
  assert.throws(() => partitionTaskWaves([{ id: 'a', dependsOn: ['b'] }, { id: 'b', dependsOn: ['a'] }]), /cycle/);
});

test('shared features and resources split otherwise disjoint tasks', () => {
  assert.deepEqual(waveIds([
    { id: 'a', paths: ['src/a.ts'], features: ['auth'] },
    { id: 'b', paths: ['src/b.ts'], features: ['auth'] },
    { id: 'c', paths: ['src/c.ts'], resources: ['port:3000'] },
    { id: 'd', paths: ['src/d.ts'], resources: ['port:3000'] },
    { id: 'e', paths: ['src/e.ts'], resources: ['db:main'] },
  ]), [['a', 'c', 'e'], ['b', 'd']]);
});

test('a feature id does not collide with an equal resource id', () => {
  assert.deepEqual(waveIds([
    { id: 'a', paths: ['src/a.ts'], features: ['db:main'] },
    { id: 'b', paths: ['src/b.ts'], resources: ['db:main'] },
  ]), [['a', 'b']]);
});

test('blank features and resources throw', () => {
  assert.throws(() => partitionTaskWaves([{ id: 'a', features: [' '] }]), /blank feature or resource/);
  assert.throws(() => partitionTaskWaves([{ id: 'a', resources: [''] }]), /blank feature or resource/);
});

function lcg(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

test('generated task graphs keep dependencies ordered and conflicting tasks apart', () => {
  const pathPool = ['src/a.ts', 'src/core/', 'src/core/x.ts', 'src/b.ts', 'lib', 'lib/y.ts'];
  const featurePool = ['f1', 'f2', 'f3'];
  const resourcePool = ['port:3000', 'port:3001', 'db:main'];
  for (let seed = 1; seed <= 300; seed++) {
    const random = lcg(seed);
    const pick = (pool: readonly string[]) => pool.filter(() => random() < 0.25);
    const count = 1 + Math.floor(random() * 8);
    const tasks: WaveTaskInput[] = Array.from({ length: count }, (_, index) => ({
      id: `t${index}`,
      ...(random() < 0.85 ? { paths: pick(pathPool) } : {}),
      features: pick(featurePool),
      resources: pick(resourcePool),
      dependsOn: Array.from({ length: index }, (_, earlier) => `t${earlier}`).filter(() => random() < 0.3),
    }));
    const shuffled = [...tasks].sort(() => random() - 0.5);
    const waves = partitionTaskWaves(shuffled);
    const waveOf = new Map(waves.flatMap((wave) => wave.tasks.map((task) => [task.id, wave.waveIndex] as const)));
    assert.equal(waveOf.size, tasks.length, `seed ${seed}: every task scheduled once`);
    assert.deepEqual(partitionTaskWaves(shuffled).map((wave) => wave.tasks.map((task) => task.id)), waves.map((wave) => wave.tasks.map((task) => task.id)));
    for (const task of tasks) {
      for (const dependency of task.dependsOn ?? []) assert.ok((waveOf.get(dependency) ?? 99) < (waveOf.get(task.id) ?? -1), `seed ${seed}: ${dependency} before ${task.id}`);
    }
    for (const wave of waves) {
      const { tasks: members } = wave;
      for (const [index, left] of members.entries()) {
        for (const right of members.slice(index + 1)) {
          const label = `seed ${seed}: ${left.id}/${right.id} in wave ${wave.waveIndex}`;
          assert.ok((left.paths ?? []).length > 0 && (right.paths ?? []).length > 0, `${label} must be scoped`);
          assert.ok(!(left.features ?? []).some((feature) => (right.features ?? []).includes(feature)), `${label} share a feature`);
          assert.ok(!(left.resources ?? []).some((resource) => (right.resources ?? []).includes(resource)), `${label} share a resource`);
          const trim = (path: string) => path.replace(/\/$/, '');
          const clash = (left.paths ?? []).map(trim).some((a) => (right.paths ?? []).map(trim).some((b) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)));
          assert.ok(!clash, `${label} overlap paths`);
        }
      }
    }
  }
});

test('respelling a generated path never changes what it conflicts with', () => {
  const pool = ['src', 'src/a.ts', 'src/core', 'src/core/a.ts', 'src-extra/a.ts', 'lib/src/a.ts'];
  const joins = ['/', '//', '/./', '\\', '\\.\\'];
  for (let seed = 1; seed <= 300; seed++) {
    const random = lcg(seed);
    const any = (values: readonly string[]) => values[Math.floor(random() * values.length)] ?? '';
    const respell = (path: string) => `${any(['', './', '././'])}${path.split('/').reduce((spelled, segment) => `${spelled}${any(joins)}${segment}`)}${any(['', '/', '/.'])}`;
    const left = any(pool);
    const right = any(pool);
    const overlap = left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
    const spellings = [respell(left), respell(right)];
    const waves = partitionTaskWaves(spellings.map((path, index) => ({ id: `t${index}`, paths: [path] })));
    assert.equal(waves.length, overlap ? 2 : 1, `seed ${seed}: ${spellings.join(' and ')}`);
  }
});

test('paths that differ only in case or Unicode form never share a wave', () => {
  const aliases: readonly (readonly [string, string])[] = [
    ['tracked.txt', 'TRACKED.txt'],
    ['docs/café.md', 'docs/café.md'],
    ['docs/CAFÉ.md', 'docs/café.md'],
    ['Src/Core', 'src/core/a.ts'],
    ['src/core/a.ts', 'SRC/'],
  ];
  for (const [left, right] of aliases) {
    const tasks = [{ id: 'left', paths: [left] }, { id: 'right', paths: [right] }];
    assert.deepEqual(waveIds(tasks), [['left'], ['right']], `${left} and ${right}`);
    assert.deepEqual(partitionTaskWaves(tasks).flatMap((wave) => wave.tasks), tasks);
  }
});

test('case folding leaves distinct siblings and differently cased features or resources in one wave', () => {
  assert.deepEqual(waveIds([
    { id: 'core', paths: ['src/Core'], features: ['Auth'], resources: ['db:Main'] },
    { id: 'extra', paths: ['SRC/core-extra/a.ts'], features: ['auth'], resources: ['db:main'] },
  ]), [['core', 'extra']]);
});

test('case-equivalent Unicode spellings never share a wave', () => {
  const aliases: readonly (readonly [string, string])[] = [
    ['gro\u1E9E.txt', 'gro\u00DF.txt'],
    ['gro\u1E9E.txt', 'GROSS.txt'],
    ['\u03BF\u03C2.md', '\u03BF\u03C3.md'],
    ['\u039F\u03A3', '\u03BF\u03C3/a.md'],
    ['a\u03A3\u200C', 'a\u03C3\u200C'],
    ['\u03AC.md', '\u0391\u0301.md'],
    ['caf\u00E9.md', 'CAFE\u0301.md'],
    ['abc\u1FB2', 'ABC\u1FBA\u0399'],
    ['a\uFB00', 'AFF'],
    ['a\u0131', 'AI'],
    ['a\u212A', 'ak'],
    ['Stra\u00DFe', 'STRASSE/a.ts'],
  ];
  for (const [left, right] of aliases) {
    const tasks = [{ id: 'left', paths: [left] }, { id: 'right', paths: [right] }];
    assert.deepEqual(waveIds(tasks), [['left'], ['right']], `${left} and ${right}`);
    assert.deepEqual(partitionTaskWaves(tasks).flatMap((wave) => wave.tasks), tasks);
  }
});

test('distinct non-ASCII files and siblings still share one wave', () => {
  const paths = ['gro\u00DF.txt', 'gros.txt', '\u03BF\u03C3.md', '\u03BF\u03C0.md', 'caf\u00E9/a.md', 'cafe/a.md', 'Stra\u00DFe-extra/a.ts', 'Stra\u00DFe/a.ts'];
  assert.deepEqual(waveIds(paths.map((path) => ({ id: path, paths: [path] }))), [paths]);
});
