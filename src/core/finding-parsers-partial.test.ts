import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseFindings, parseVegaJson } from './finding-parsers.js';

const input = { stdout: '', stderr: '', exitCode: 0,
  command: 'check', tool: 'custom', worktreeRoot: '/workspace/project' } satisfies Parameters<typeof parseFindings>[1];

type Parser = Parameters<typeof parseFindings>[0];

const message = { ruleId: 'r', severity: 1, message: 'm' };
const file = { filePath: 'a.ts', messages: [message] };
const rule = { name: 'r', severity: 'warn' };
const violation = { from: 'a.ts', to: 'b.ts', rule };
const module = { source: 'a.ts', valid: false, rules: [rule] };
const edge = { resolved: 'b.ts', valid: false, rules: [rule] };
const result = { level: 'warning', message: { text: 'm' } };
const finding = { file: 'a.ts', ruleId: 'r', line: 1, severity: 'warn', message: 'm' };
const sarif = (runs: unknown[]) => ({ version: '2.1.0', runs });

test('reports malformed entries beside recognized findings and keeps those findings', () => {
  const cases: readonly [Parser, unknown][] = [
    ['eslint-json', [file, { filePath: 'b.ts' }]],
    ['eslint-json', [{ ...file, messages: [message, { severity: 2 }] }]],
    ['eslint-json', [{ ...file, messages: [message, { ...message, severity: '2' }] }]],
    ['depcruise-json', { summary: { violations: [violation, { from: 'a.ts' }] } }],
    ['depcruise-json', { summary: { violations: [violation, { ...violation, rule: { name: 'x' } }] } }],
    ['depcruise-json', { summary: { violations: {} }, modules: [module] }],
    ['depcruise-json', { modules: [module, {}] }],
    ['depcruise-json', { modules: [{ ...module, dependencies: {} }] }],
    ['depcruise-json', { modules: [{ ...module, dependencies: [{}] }] }],
    ['depcruise-json', { modules: [{ ...module, rules: {}, dependencies: [edge] }] }],
    ['depcruise-json', { modules: [{ ...module, dependencies: [{ ...edge, rules: [] }] }] }],
    ['sarif', sarif([{ results: [result] }, null])],
    ['sarif', sarif([{ results: [result] }, { results: {} }])],
    ['sarif', sarif([{ results: [result, { level: 'error' }] }])],
    ['sarif', sarif([{ results: [result, { ...result, level: 'fatal' }] }])],
    ['vega-json', { findings: [finding, { file: 'b.ts' }] }],
  ];
  for (const [parser, report] of cases) {
    const stdout = JSON.stringify(report);
    for (const exitCode of [0, 1]) {
      const parsed = parseFindings(parser, { ...input, exitCode, stdout });
      assert.equal(parsed.findings.length, 1, stdout);
      assert.match(parsed.error ?? '', /malformed/, stdout);
    }
  }
});

test('does not let the other stream launder a malformed report', () => {
  const clean = '{"findings":[]}';
  for (const [stdout, stderr] of [
    [JSON.stringify([finding, {}]), clean],
    ['[{}]', clean],
    ['building...', JSON.stringify([finding, {}])],
  ] satisfies [string, string][]) {
    assert.match(parseFindings('vega-json', { ...input, stdout, stderr }).error ?? '', /malformed/, stdout);
  }
  assert.match(parseFindings('vega-json', { ...input, stdout: '[{}]' }).error ?? '', /malformed/);
});

test('accepts progress text, unsupported levels and optional omissions beside valid warnings', () => {
  const cases: readonly [Parser, unknown][] = [
    ['eslint-json', [{ ...file, messages: [message, { severity: 0, message: 'off' }] }]],
    ['depcruise-json', { summary: { violations: [
      violation, { ...violation, rule: { name: 'i', severity: 'info' } },
      { ...violation, rule: { name: 'g', severity: 'ignore' } },
    ] } }],
    ['sarif', sarif([{}, { results: [result, { ...result, level: 'none' }] }])],
    ['vega-json', [finding]],
  ];
  for (const [parser, report] of cases) {
    const parsed = parseFindings(parser, { ...input, stdout: JSON.stringify(report), stderr: 'progress 100%' });
    assert.equal(parsed.error, undefined, parser);
    assert.equal(parsed.findings.length, 1, parser);
  }
  assert.equal(parseVegaJson(JSON.stringify([finding, {}]), input.worktreeRoot).length, 1);
});
