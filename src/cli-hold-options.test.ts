import assert from 'node:assert/strict';
import test from 'node:test';
import { assertHoldRecordingOptions } from './cli-hold-options.js';

const required = ['--record-holds', 'watch-post-merge', '42', '--recheck-features'];

test('hold recording accepts required options before or after the operands', () => {
  assert.doesNotThrow(() => assertHoldRecordingOptions(required));
  assert.doesNotThrow(() => assertHoldRecordingOptions([
    'watch-post-merge', '42', '--json', '--record-holds', '--recheck-features',
  ]));
});

test('hold recording accepts repeated distinct checks, inline string values, spaces, and Unicode', () => {
  assert.doesNotThrow(() => assertHoldRecordingOptions([
    '--record-holds', '--expected-check=build check', '--expected-check', 'ユニット',
    'watch-post-merge', '9007199254740991', '--recheck-features',
    '--release-check=deploy β', '--release-check', 'smoke test', '--cwd', '/tmp/my repo', '--home=/tmp/家', '--json',
  ]));
});

test('hold recording rejects absent or repeated required flags and singleton options', () => {
  const cases = [
    ['watch-post-merge', '42', '--recheck-features'],
    ['--record-holds', 'watch-post-merge', '42'],
    [...required, '--record-holds'],
    [...required, '--recheck-features'],
    [...required, '--json', '--json'],
    [...required, '--cwd', '/tmp/a', '--cwd', '/tmp/b'],
    [...required, '--home', '/tmp/a', '--home', '/tmp/b'],
  ];
  for (const args of cases) assert.throws(() => assertHoldRecordingOptions(args));
});

test('hold recording rejects duplicate checks and overlap between check lists', () => {
  const cases = [
    [...required, '--expected-check', 'build', '--expected-check=build'],
    [...required, '--release-check', 'deploy', '--release-check=deploy'],
    [...required, '--expected-check', 'shared', '--release-check', 'shared'],
  ];
  for (const args of cases) assert.throws(() => assertHoldRecordingOptions(args));
});

test('hold recording rejects malformed operands, values, terminators, and unsupported flags', () => {
  const cases = [
    ['--record-holds', 'watch-post-merge', '--recheck-features'],
    [...required, 'extra'],
    ['--record-holds', 'watch-post-merge', '--recheck-features', '--cwd', '--json', '42'],
    [...required, '--cwd=-leading'],
    [...required, '--expected-check='],
    [...required, '--release-check= padded'],
    [...required, '--home=/tmp/trailing '],
    [...required, '--expected-check=bad\u0000name'],
    [...required, '--release-check=bad\u0085name'],
    [...required, '--'],
    [...required, '--dry-run'],
    [...required, '--merge'],
    [...required, '--json=true'],
  ];
  for (const args of cases) assert.throws(() => assertHoldRecordingOptions(args));
});

test('hold recording accepts only canonical positive safe decimal pull request numbers', () => {
  for (const number of ['1', '42', '9007199254740991']) {
    assert.doesNotThrow(() => assertHoldRecordingOptions(['--record-holds', 'watch-post-merge', number, '--recheck-features']));
  }
  for (const number of ['0', '01', '1e3', '1.0', '+1', '-1', ' 1', '1 ', '9007199254740992']) {
    assert.throws(() => assertHoldRecordingOptions(['--record-holds', 'watch-post-merge', number, '--recheck-features']));
  }
});
