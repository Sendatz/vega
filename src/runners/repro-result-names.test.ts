import assert from 'node:assert/strict';
import test from 'node:test';
import { assessReproResults, type ReproObservation } from './repro-results.js';

type Point = 'pass' | 'fail' | 'crash' | 'skip' | 'todo';
type Subject = 'regression' | 'acceptance';

const other = 'returns the other value';
const subjects = ['regression', 'acceptance'] as const;
const roles = ['before', 'regression', 'acceptance'] as const;

const clearNames: readonly (readonly [title: string, printed: string])[] = [
  ['keeps the saved value', 'keeps the saved value'],
  ['fix #132', String.raw`fix \#132`],
  ['#', String.raw`\#`],
  ['keeps # SKIP text', String.raw`keeps \# SKIP text`],
  ['ends with # TODO', String.raw`ends with \# TODO`],
  [String.raw`keeps \# text`, String.raw`keeps \\\# text`],
  [String.raw`keeps \\ pairs`, String.raw`keeps \\\\ pairs`],
  [String.raw`C:\Users\Sam`, String.raw`C:\\Users\\Sam`],
  [String.raw`\\server\Data`, String.raw`\\\\server\\Data`],
  [String.raw`\B\T\N\V\F\R`, String.raw`\\B\\T\\N\\V\\F\\R`],
  ['src/runners/total', 'src/runners/total'],
  ['保存した値 #7 を返す', String.raw`保存した値 \#7 を返す`],
  [String.raw`日本語\値`, String.raw`日本語\\値`],
];

function report(printed: string, point: Point): ReproObservation {
  const failed = point === 'fail' || point === 'crash';
  const directive = point === 'skip' ? ' # SKIP' : point === 'todo' ? ' # TODO' : '';
  const stdout = [
    'TAP version 13',
    `# Subtest: ${printed}`,
    `${failed ? 'not ok' : 'ok'} 1 - ${printed}${directive}`,
    '  ---',
    '  duration_ms: 0.5',
    "  type: 'test'",
    ...(failed ? ["  failureType: 'testCodeFailure'", "  error: 'broken'"] : []),
    ...(point === 'fail' ? ["  code: 'ERR_ASSERTION'", "  name: 'AssertionError'"] : []),
    ...(point === 'crash' ? ["  code: 'ERR_TEST_FAILURE'", "  name: 'TypeError'"] : []),
    '  ...',
    '1..1',
    '# tests 1',
    '# suites 0',
    `# pass ${point === 'pass' ? 1 : 0}`,
    `# fail ${failed ? 1 : 0}`,
    '# cancelled 0',
    `# skipped ${point === 'skip' ? 1 : 0}`,
    `# todo ${point === 'todo' ? 1 : 0}`,
    '# duration_ms 40.5',
    '',
  ].join('\n');
  return {
    exitCode: failed ? 1 : 0,
    signal: null,
    timedOut: false,
    stdoutTruncated: false,
    stderrTruncated: false,
    stdout,
    stderr: '',
  };
}

function inputFor(subject: Subject, title: string, printed: string) {
  const isRegression = subject === 'regression';
  const regressionPrinted = isRegression ? printed : other;
  return {
    regressionName: isRegression ? title : other,
    acceptanceName: isRegression ? other : title,
    before: report(regressionPrinted, 'fail'),
    regression: report(regressionPrinted, 'pass'),
    acceptance: report(isRegression ? other : printed, 'pass'),
  };
}

function kindWith(role: (typeof roles)[number], title: string, printed: string, run: ReproObservation): string {
  const subject = role === 'acceptance' ? 'acceptance' : 'regression';
  return assessReproResults({ ...inputFor(subject, title, printed), [role]: run }).kind;
}

test('matches a literal title with its printed TAP name and reports the failing role', () => {
  for (const [title, printed] of clearNames) {
    for (const subject of subjects) {
      const input = inputFor(subject, title, printed);
      assert.deepEqual(assessReproResults(input), { kind: 'pass' }, `${subject} ${title}`);
      assert.deepEqual(
        assessReproResults({ ...input, [subject]: report(printed, 'fail') }),
        { kind: 'fail', failed: [subject] },
        `${subject} ${title}`,
      );
    }
  }
});

test('holds a report for any other name in each role', () => {
  for (const [title, printed] of clearNames) {
    const wrongNames = [title, printed.toLowerCase(), printed.toUpperCase(), `${printed} again`]
      .filter((name) => name !== printed);
    for (const role of roles) {
      for (const wrong of wrongNames) {
        const run = report(wrong, role === 'before' ? 'fail' : 'pass');
        assert.equal(kindWith(role, title, printed, run), 'hold', `${role} ${title} ${wrong}`);
      }
    }
  }
});

test('holds a plan title copied from the printed TAP name', () => {
  for (const [title, printed] of clearNames) {
    if (title === printed) continue;
    for (const subject of subjects) {
      assert.equal(assessReproResults(inputFor(subject, printed, printed)).kind, 'hold', `${subject} ${printed}`);
    }
  }
});

test('holds both names that share a printed control escape', () => {
  const pairs = [['\b', 'b'], ['\t', 't'], ['\n', 'n'], ['\v', 'v'], ['\f', 'f'], ['\r', 'r']] as const;
  const surroundings = [
    ['a', 'a', 'b'],
    ['a\\', 'a\\\\', 'b'],
    ['a\\\\', 'a\\\\\\\\', 'b'],
    ['C:\\Data', 'C:\\\\Data', 'otal'],
    ['値 #7 ', '値 \\#7 ', '値'],
  ] as const;
  for (const [control, letter] of pairs) {
    for (const [prefix, printedPrefix, suffix] of surroundings) {
      const printed = `${printedPrefix}\\\\${letter}${suffix}`;
      for (const title of [`${prefix}${control}${suffix}`, `${prefix}\\${letter}${suffix}`, printed]) {
        for (const subject of subjects) {
          const input = inputFor(subject, title, printed);
          const label = `${subject} ${JSON.stringify(title)}`;
          assert.equal(assessReproResults(input).kind, 'hold', label);
          assert.equal(assessReproResults({ ...input, [subject]: report(printed, 'fail') }).kind, 'hold', label);
        }
      }
    }
  }
});

test('holds names that share a printed replacement character', () => {
  const texts = [
    ['\ufffd', '\ufffd'],
    ['\ud83c', '\ufffd'],
    ['\udf1f', '\ufffd'],
    ['\udf1f\ud83c', '\ufffd\ufffd'],
  ] as const;
  const surroundings = [
    ['a', 'a', 'b'],
    ['fix #132 ', 'fix \\#132 ', ''],
    ['値 #7 ', '値 \\#7 ', '値'],
    ['🌟', '🌟', '🌟'],
  ] as const;
  for (const [text, printedText] of texts) {
    for (const [prefix, printedPrefix, suffix] of surroundings) {
      const title = `${prefix}${text}${suffix}`;
      const printed = `${printedPrefix}${printedText}${suffix}`;
      for (const subject of subjects) {
        const input = inputFor(subject, title, printed);
        for (const point of ['pass', 'fail'] as const) {
          assert.deepEqual(
            assessReproResults({ ...input, [subject]: report(printed, point) }),
            { kind: 'hold', reason: 'test names are ambiguous in TAP output' },
            `${subject} ${point} ${JSON.stringify(title)}`,
          );
        }
      }
    }
  }
});

test('matches names with valid surrogate pairs', () => {
  const names = [
    ['🌟', '🌟'],
    ['\ud83c\udf1f', '🌟'],
    ['🌟🌟 again', '🌟🌟 again'],
    ['値 #7 🌟 を返す', String.raw`値 \#7 🌟 を返す`],
    ['𠮷野家', '𠮷野家'],
  ] as const;
  for (const [title, printed] of names) {
    for (const subject of subjects) {
      const input = inputFor(subject, title, printed);
      assert.deepEqual(assessReproResults(input), { kind: 'pass' }, `${subject} ${title}`);
      assert.deepEqual(
        assessReproResults({ ...input, [subject]: report(printed, 'fail') }),
        { kind: 'fail', failed: [subject] },
        `${subject} ${title}`,
      );
    }
  }
});

test('explains that a title is ambiguous', () => {
  assert.deepEqual(assessReproResults(inputFor('regression', String.raw`a\tb`, String.raw`a\\tb`)), {
    kind: 'hold',
    reason: 'test names are ambiguous in TAP output',
  });
});

test('keeps real directives and crashes distinct from literal title text', () => {
  const title = 'fix #132';
  const printed = String.raw`fix \#132`;
  for (const role of roles) {
    for (const point of ['skip', 'todo', 'crash'] as const) {
      assert.equal(kindWith(role, title, printed, report(printed, point)), 'hold', `${role} ${point}`);
    }
    const directive = report('fix', 'skip');
    assert.equal(kindWith(role, 'fix # SKIP', String.raw`fix \# SKIP`, directive), 'hold', role);
    assert.equal(kindWith(role, 'fix', 'fix', directive), 'hold', role);
  }
  assert.equal(kindWith('before', title, printed, report(printed, 'pass')), 'hold');
});
