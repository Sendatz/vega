import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderHelp } from './cli-help.js';

test('top-level help lists primary commands unless all commands are requested', () => {
  const primary = renderHelp([]);
  const all = renderHelp(['--all']);
  for (const text of [primary, all]) {
    assert.match(text, /^Vega checks code changes/);
    assert.match(text, /\nUsage: svega <command> \[options\]\n/);
    assert.match(text, /\n  check +Run static checks on the current changes\.\n/);
  }
  assert.doesNotMatch(primary, /\n  upgrade /);
  assert.match(primary, /\nIn a coding tool, type \/svega /);
  assert.match(all, /\n  upgrade /);
  assert.doesNotMatch(all, /\nIn a coding tool/);
});

test('top-level JSON help carries the whole command catalogue with or without all', () => {
  const json = renderHelp(['--json']);
  assert.equal(renderHelp(['--all', '--json']), json);
  const catalogue: {
    readonly primary: readonly string[];
    readonly commands: readonly { readonly name: string }[];
  } = JSON.parse(json);
  const names = catalogue.commands.map(({ name }) => name);
  assert.ok(catalogue.primary.includes('check'));
  assert.ok(!catalogue.primary.includes('upgrade'));
  assert.ok(names.includes('check'));
  assert.ok(names.includes('upgrade'));
});
