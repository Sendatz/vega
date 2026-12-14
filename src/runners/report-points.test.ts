import assert from 'node:assert/strict';
import test from 'node:test';
import type { NamesFile } from './report-files.js';
import { specPassingPoint, tapPassingPoint } from './report-points.js';

function files(...names: readonly string[]): NamesFile {
  return (name) => names.includes(name);
}

const noFiles = files();

function tap(line: string, namesFile = noFiles, rest: readonly string[] = []) {
  return tapPassingPoint([line, ...rest], 0, namesFile);
}

function spec(line: string, namesFile = noFiles, rawLine = line) {
  return specPassingPoint([line], 0, namesFile, rawLine);
}

test('a passing TAP or spec line with an ordinary name is a test', () => {
  assert.equal(tap('ok 1 - adds values'), 'test');
  assert.equal(tap('    ok 12 - adds values'), 'test');
  assert.equal(spec('✔ adds values (0.245333ms)'), 'test');
  assert.equal(spec('  ✔ adds values (3ms)'), 'test');
});

test('the line is read at the requested index', () => {
  assert.equal(tapPassingPoint(['not ok 1 - first', 'ok 2 - second'], 1, noFiles), 'test');
  assert.equal(specPassingPoint(['✖ first (1ms)', '✔ second (1ms)'], 1, noFiles, '✔ second (1ms)'), 'test');
  assert.equal(tapPassingPoint([], 0, noFiles), undefined);
  assert.equal(specPassingPoint([], 0, noFiles, ''), undefined);
});

test('a name with a script suffix is a file load in any letter case', () => {
  for (const suffix of ['cjs', 'mjs', 'js', 'cts', 'mts', 'ts', 'jsx', 'tsx', 'MJS', 'Ts']) {
    assert.equal(tap(`ok 1 - empty.test.${suffix}`), 'file-load', suffix);
    assert.equal(spec(`✔ empty.test.${suffix} (26.479541ms)`), 'file-load', suffix);
  }
  assert.equal(tap('ok 1 - empty.test.js  '), 'file-load');
  assert.equal(tap('ok 1 - reads data.json'), 'test');
  assert.equal(spec('✔ serves /health.js route (1ms)'), 'test');
});

test('a top-level name of a real file is a file load without a script suffix', () => {
  assert.equal(tap('ok 1 - checks/smoke', files('checks/smoke')), 'file-load');
  assert.equal(spec('✔ checks/smoke (1.5ms)', files('checks/smoke')), 'file-load');
});

test('a nested name of a real file stays a test', () => {
  assert.equal(tap('    ok 1 - checks/smoke', files('checks/smoke')), 'test');
  assert.equal(spec('  ✔ checks/smoke (1.5ms)', files('checks/smoke')), 'test');
});

test('a nested script name is a file load in TAP and no point in spec', () => {
  assert.equal(tap('    ok 1 - helper.ts'), 'file-load');
  assert.equal(spec('  ✔ helper.ts (1ms)'), undefined);
});

test('TAP escapes of hashes and backslashes are removed before the file lookup', () => {
  assert.equal(tap('ok 1 - load \\# one', files('load # one')), 'file-load');
  assert.equal(tap('ok 1 - dir\\\\load', files('dir\\load')), 'file-load');
});

test('control characters printed as escapes still name the file', () => {
  assert.equal(spec('✔ load\\tone (1ms)', files('load\tone')), 'file-load');
  assert.equal(tap('ok 1 - load\\\\tone', files('load\tone')), 'file-load');
});

test('an escaped hash is part of the name and not a directive', () => {
  assert.equal(tap('ok 1 - load \\# SKIP item'), 'test');
  assert.equal(tap('ok 1 - load \\# TODO item'), 'test');
});

test('skipped and todo points are not execution', () => {
  for (const directive of ['# SKIP', '# TODO', '# skip', '# Todo later', '#SKIP']) {
    assert.equal(tap(`ok 1 - adds values ${directive}`), undefined, directive);
    assert.equal(spec(`✔ adds values (1ms) ${directive}`), undefined, directive);
  }
  assert.equal(tap('ok 1 - empty.test.js # SKIP'), undefined);
  assert.equal(tap('ok 1 - adds values # SKIPPED'), 'test');
});

test('a spec file name that reads like a directive is still a file load', () => {
  for (const name of ['load # TODO item', 'load # SKIP item']) {
    assert.equal(spec(`✔ ${name} (1ms)`, files(name)), 'file-load', name);
    assert.equal(spec(`✔ ${name} (1ms)`), undefined, name);
  }
});

test('a TAP point whose YAML block says suite is not a point', () => {
  const block = ['  ---', '  duration_ms: 1.5', "  type: 'suite'", '  ...'];
  assert.equal(tap('ok 1 - arithmetic', noFiles, block), undefined);
  assert.equal(tapPassingPoint(['    ok 1 - inner', ...block.map((line) => `    ${line}`)], 0, noFiles), undefined);
});

test('a TAP suite marker outside the YAML block of the point is ignored', () => {
  const marker = "  type: 'suite'";
  assert.equal(tap('ok 1 - adds', noFiles, ['  ---', '  duration_ms: 1', '  ...', marker]), 'test');
  assert.equal(tap('ok 1 - adds', noFiles, ['ok 2 - arithmetic', '  ---', marker]), 'test');
  assert.equal(tap('ok 1 - adds', noFiles, ['  ---', `  ${marker}`, '  ...']), 'test');
  assert.equal(tap('ok 1 - adds', noFiles, ['  ---', "  type: 'test'", '  ...']), 'test');
});

test('a spec line needs a duration in milliseconds', () => {
  assert.equal(spec('✔ adds values'), undefined);
  assert.equal(spec('✔ adds values (1s)'), undefined);
  assert.equal(spec('✔ adds values(1ms)'), undefined);
  assert.equal(spec('✔ adds values (1ms) trailing'), undefined);
  assert.equal(spec('✔ waits (5ms) (12ms)'), 'test');
});

test('colored spec labels are read from the cleaned line', () => {
  const raw = '\x1b[32m✔ adds values \x1b[90m(1ms)\x1b[39m\x1b[39m';
  assert.equal(spec('✔ adds values (1ms)', noFiles, raw), 'test');
});

test('a file name that holds ANSI codes is found through the raw label', () => {
  const name = 'load\x1b[31mred';
  const raw = `\x1b[32m✔ ${name} \x1b[90m(1ms)\x1b[39m\x1b[39m`;
  assert.equal(spec('✔ loadred (1ms)', files(name), raw), 'file-load');
  assert.equal(spec('✔ loadred (1ms)', noFiles, raw), 'test');
  assert.equal(spec('  ✔ loadred (1ms)', files(name), `  ${raw}`), 'test');
});

test('failed, skipped, suite and foreign lines are not points', () => {
  for (const line of ['not ok 1 - adds', 'ok - adds', 'ok 1 adds', '# ok 1 - adds', 'ok 1 - ', '✓ adds (1 ms)']) {
    assert.equal(tap(line), undefined, line);
  }
  for (const line of ['✖ adds (1ms)', '﹣ adds (1ms) # SKIP', '▶ arithmetic', '✓ adds (1ms)', 'ok 1 - adds']) {
    assert.equal(spec(line), undefined, line);
  }
});
