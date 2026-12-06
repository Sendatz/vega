import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  parseDepcruiseJson, parseEslintJson, parseFindings, parseSarifJson, parseTscOutput, parseVegaJson,
} from './finding-parsers.js';

const root = '/workspace/project';

test('parses colored TypeScript diagnostics, continuations, and root errors', () => {
  const output = [
    '\x1b[96mC:\\Project\\src\\a (old).vue\x1b[0m(8,4): \x1b[91merror\x1b[0m TS2322: Type mismatch.',
    '  More detail.',
    '    Nested detail.',
    'error TS18003: No inputs were found.',
  ].join('\r\n');

  assert.deepEqual(parseTscOutput(output, 'c:\\project', 'vue-tsc'), [
    {
      tool: 'vue-tsc', ruleId: 'TS2322', file: 'src/a (old).vue', line: 8, column: 4,
      severity: 'error', message: 'Type mismatch.\n  More detail.\n    Nested detail.',
    },
    {
      tool: 'vue-tsc', ruleId: 'TS18003', file: 'tsconfig.json', line: 1,
      severity: 'error', message: 'No inputs were found.',
    },
  ]);
});

test('parses TypeScript pretty locations and keeps source excerpts out of messages', () => {
  const output = [
    '\x1b[96msrc/a.ts\x1b[0m:\x1b[93m3\x1b[0m:\x1b[93m7\x1b[0m - \x1b[91merror\x1b[0m\x1b[90m TS2322: \x1b[0mType mismatch.',
    '',
    '\x1b[7m3\x1b[0m const value: number = "example";',
    '\x1b[7m \x1b[0m \x1b[91m      ~~~~~\x1b[0m',
    '',
    'Found 1 error in src/a.ts:3',
  ].join('\n');

  assert.deepEqual(parseTscOutput(output, root), [{
    tool: 'tsc', ruleId: 'TS2322', file: 'src/a.ts', line: 3, column: 7,
    severity: 'error', message: 'Type mismatch.',
  }]);
});

test('parses ESLint severities and reports fatal errors without a rule or position', () => {
  const output = JSON.stringify([
    {
      filePath: root + '/src/a.js',
      messages: [
        { ruleId: 'no-unused-vars', severity: 1, message: 'Unused variable.', line: 3, column: 5 },
        { ruleId: 'no-undef', severity: 2, message: 'Unknown variable.', line: 4 },
      ],
    },
    {
      filePath: '.\\src\\b.js',
      messages: [{ ruleId: null, fatal: true, severity: 2, message: 'Parsing error: Unexpected token.' }],
    },
  ]);

  assert.deepEqual(parseEslintJson(output, root, 'custom'), [
    {
      tool: 'custom', ruleId: 'no-unused-vars', file: 'src/a.js', line: 3, column: 5,
      severity: 'warn', message: 'Unused variable.',
    },
    {
      tool: 'custom', ruleId: 'no-undef', file: 'src/a.js', line: 4,
      severity: 'error', message: 'Unknown variable.',
    },
    {
      tool: 'custom', ruleId: 'parse-error', file: 'src/b.js', line: 1,
      severity: 'error', message: 'Parsing error: Unexpected token.',
    },
  ]);
  assert.deepEqual(parseEslintJson('invalid JSON', root), []);
});

test('parses dependency-cruiser summary violations', () => {
  const output = JSON.stringify({
    summary: { violations: [
      { from: root + '/src/a.ts', to: 'src/b.ts', rule: { name: 'layers', severity: 'error' } },
      { from: './src/b.ts', to: 'src/c.ts', rule: { name: 'unused', severity: 'warn' } },
      { from: './src/c.ts', to: 'src/d.ts', rule: { name: 'info-only', severity: 'info' } },
      { from: null },
    ] },
  });

  assert.deepEqual(parseDepcruiseJson(output, root), [
    {
      tool: 'depcruise', ruleId: 'layers', file: 'src/a.ts', line: 1, severity: 'error',
      message: root + '/src/a.ts -> src/b.ts violates layers.',
    },
    {
      tool: 'depcruise', ruleId: 'unused', file: 'src/b.ts', line: 1, severity: 'warn',
      message: './src/b.ts -> src/c.ts violates unused.',
    },
  ]);
});

test('parses rule violations on dependency-cruiser modules and their edges', () => {
  const output = JSON.stringify({
    modules: [{
      source: './src/a.ts',
      valid: false,
      rules: [{ name: 'required-import', severity: 'warn' }],
      dependencies: [
        { resolved: 'src/b.ts', valid: true },
        {
          resolved: 'src/c.ts',
          valid: false,
          rules: [{ name: 'cycle', severity: 'error' }, { name: 'layer', severity: 'warn' }],
        },
      ],
    }],
  });

  assert.deepEqual(parseDepcruiseJson(output, root).map(({ file, ruleId, severity }) => [file, ruleId, severity]), [
    ['src/a.ts', 'required-import', 'warn'],
    ['src/a.ts', 'cycle', 'error'],
    ['src/a.ts', 'layer', 'warn'],
  ]);
});

test('parses SARIF runs with file URIs, relative URIs, and optional locations', () => {
  const output = JSON.stringify({
    version: '2.1.0',
    runs: [
      { results: [{
        ruleId: 'unsafe-call',
        level: 'error',
        message: { text: 'Unsafe call.' },
        locations: [{ physicalLocation: {
          artifactLocation: { uri: 'file://' + root + '/src/file%20name.ts' },
          region: { startLine: 7, startColumn: 2 },
        } }],
      }] },
      { results: [
        {
          ruleId: 'unused-import',
          level: 'warning',
          message: { text: 'Unused import.' },
          locations: [{ physicalLocation: { artifactLocation: { uri: './src/../lib/a.ts' } } }],
        },
        { ruleId: 'configuration', level: 'note', message: { text: 'Configuration notice.' } },
      ] },
    ],
  });

  assert.deepEqual(parseSarifJson(output, root, 'policy'), [
    {
      tool: 'policy', ruleId: 'unsafe-call', file: 'src/file name.ts', line: 7, column: 2,
      severity: 'error', message: 'Unsafe call.',
    },
    {
      tool: 'policy', ruleId: 'unused-import', file: 'lib/a.ts', line: 1,
      severity: 'warn', message: 'Unused import.',
    },
    {
      tool: 'policy', ruleId: 'configuration', file: '.', line: 1,
      severity: 'warn', message: 'Configuration notice.',
    },
  ]);
});

test('validates Vega findings and applies the default tool only when omitted', () => {
  const finding = {
    tool: 'policy', ruleId: 'checked', file: root + '/src/a.ts', line: 3, column: 2,
    severity: 'error', message: 'Check failed.', fixHint: 'Update the fixture.',
  };
  const output = JSON.stringify({ findings: [
    finding,
    { ...finding, tool: undefined, file: './src\\b.ts', column: undefined, fixHint: undefined },
    { ...finding, tool: 'constructor' },
    { ...finding, tool: null },
    { ...finding, ruleId: '' },
    { ...finding, file: '' },
    { ...finding, line: '3' },
    { ...finding, line: 1.5 },
    { ...finding, column: 0 },
    { ...finding, severity: 'warning' },
    { ...finding, message: null },
    { ...finding, fixHint: 123 },
    null,
  ] });

  assert.deepEqual(parseVegaJson(output, root, 'terraform'), [
    { ...finding, file: 'src/a.ts' },
    {
      tool: 'terraform', ruleId: 'checked', file: 'src/b.ts', line: 3,
      severity: 'error', message: 'Check failed.',
    },
  ]);
  assert.deepEqual(parseVegaJson(JSON.stringify([finding]), root), [{ ...finding, file: 'src/a.ts' }]);
});

test('normalizes equivalent worktree paths and keeps sibling files relative to the root', () => {
  const entries = [root, '.\\', root + '/../outside/a.ts'].map((file) => ({
    ruleId: 'checked', file, line: 1, severity: 'error', message: 'Check failed.',
  }));
  assert.deepEqual(parseVegaJson(JSON.stringify(entries), root).map(({ file }) => file), [
    '.', '.', '../outside/a.ts',
  ]);
});

test('converts a nonzero exit code into one root finding using the available output', () => {
  const input = { stdout: 'stdout details\n', stderr: '  stderr details\n', exitCode: 7,
    command: 'check', tool: 'custom', worktreeRoot: root } satisfies Parameters<typeof parseFindings>[1];

  assert.deepEqual(parseFindings('exit-code', { ...input, exitCode: 0 }), { findings: [] });
  assert.deepEqual(parseFindings('exit-code', input), { findings: [{
    tool: 'custom', file: '.', line: 1, ruleId: 'exit-code', severity: 'error', message: 'stderr details',
  }] });
  assert.equal(parseFindings('exit-code', { ...input, stderr: '' }).findings[0]?.message, 'stdout details');
  assert.match(parseFindings('exit-code', { ...input, stdout: '', stderr: '' }).findings[0]?.message ?? '', /check.*7/);
});

test('dispatches each structured format and handles diagnostics on either stream', () => {
  const input = { stdout: '', stderr: '', exitCode: 1,
    command: 'check', tool: 'custom', worktreeRoot: root } satisfies Parameters<typeof parseFindings>[1];
  const cases = [
    ['tsc', { tool: 'vue-tsc', stderr: 'src/a.ts(1,1): error TS2322: a' }, 'vue-tsc', 'TS2322'],
    ['eslint-json', { stderr: JSON.stringify([{ filePath: 'src/a.ts', messages: [
      { ruleId: 'lint', severity: 2, message: 'a' },
    ] }]) }, 'custom', 'lint'],
    ['depcruise-json', { stdout: JSON.stringify({ summary: { violations: [
      { from: 'src/a.ts', to: 'src/b.ts', rule: { name: 'layer', severity: 'error' } },
    ] } }) }, 'depcruise', 'layer'],
    ['sarif', { stdout: JSON.stringify({ version: '2.1.0', runs: [{ results: [
      { ruleId: 'sarif-rule', level: 'error', message: { text: 'a' } },
    ] }] }) }, 'custom', 'sarif-rule'],
    ['vega-json', { stdout: JSON.stringify([
      { file: 'src/a.ts', ruleId: 'vega-rule', line: 1, severity: 'error', message: 'a' },
    ]) }, 'custom', 'vega-rule'],
  ] satisfies readonly [
    Parameters<typeof parseFindings>[0], Partial<Parameters<typeof parseFindings>[1]>, string, string,
  ][];

  for (const [parser, output, tool, ruleId] of cases) {
    const result = parseFindings(parser, { ...input, ...output });
    assert.equal(result.error, undefined, parser);
    assert.deepEqual(result.findings.map((finding) => [finding.tool, finding.ruleId]), [[tool, ruleId]], parser);
  }
});

test('fails closed on unrecognized nonzero output and accepts valid empty reports', () => {
  const input = { stdout: '', stderr: 'binary not found', exitCode: 127,
    command: 'check', tool: 'custom', worktreeRoot: root } satisfies Parameters<typeof parseFindings>[1];
  const cases = [
    ['tsc', undefined],
    ['eslint-json', '[{"filePath":"src/a.ts","messages":[]}]'],
    ['depcruise-json', '{"summary":{"violations":[]}}'],
    ['sarif', '{"version":"2.1.0","runs":[{"results":[]}]}'],
    ['vega-json', '{"findings":[]}'],
  ] satisfies readonly [Parameters<typeof parseFindings>[0], string | undefined][];

  for (const [parser, emptyReport] of cases) {
    const missing = parseFindings(parser, input);
    assert.deepEqual(missing.findings, [], parser);
    assert.match(missing.error ?? '', /check.*127.*binary not found/s, parser);
    assert.equal(parseFindings(parser, { ...input, stdout: '{"exitCode":127}', stderr: '' }).error !== undefined, true, parser);
    assert.deepEqual(parseFindings(parser, { ...input, exitCode: 0 }), { findings: [] }, parser);
    if (emptyReport !== undefined) {
      assert.deepEqual(parseFindings(parser, { ...input, stdout: emptyReport, stderr: '' }), { findings: [] }, parser);
    }
  }
  assert.equal(parseFindings('vega-json', { ...input, stdout: '{"findings":[{}]}' }).error !== undefined, true);
});

test('fails closed on nonzero reports containing only unsupported diagnostic levels', () => {
  const input = { stdout: '', stderr: '', exitCode: 1,
    command: 'check', tool: 'custom', worktreeRoot: root } satisfies Parameters<typeof parseFindings>[1];
  const cases = [
    ['eslint-json', [{ filePath: 'src/a.ts', messages: [{ severity: 0, message: 'a' }] }]],
    ['depcruise-json', { summary: { violations: [
      { from: 'src/a.ts', to: 'src/b.ts', rule: { name: 'notice', severity: 'info' } },
    ] } }],
    ['sarif', { version: '2.1.0', runs: [{ results: [{ level: 'none', message: { text: 'a' } }] }] }],
  ] satisfies readonly [Parameters<typeof parseFindings>[0], unknown][];

  for (const [parser, report] of cases) {
    const result = parseFindings(parser, { ...input, stdout: JSON.stringify(report) });
    assert.deepEqual(result.findings, [], parser);
    assert.ok(result.error, parser);
  }
});
