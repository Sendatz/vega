import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { cliVersion, splitCommand, versionText, write } from './cli-version.js';

const manifest: { readonly version: string } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const text = `svega ${manifest.version}`;
const json = `{"version":"${manifest.version}"}`;

function respond(argv: readonly string[]): string | undefined {
  const { command, args } = splitCommand(argv);
  return versionText(command, args);
}

test('version requests print the package version around global options', () => {
  assert.equal(cliVersion(), manifest.version);
  for (const flag of ['--version', '-v']) {
    for (const argv of [
      [flag], ['--cwd', '/repo', '--home=/home', flag], ['--cwd', '-v', flag], ['--home', '--version', flag],
      ['--cwd=--version', '--home=-v', flag], [flag, '--cwd', '/repo'],
    ]) assert.equal(respond(argv), text, argv.join(' '));
    for (const argv of [
      ['--json', flag], [flag, '--json'], ['--cwd', '-v', '--json', '--home', '--version', flag],
      ['--home=/home', flag, '--cwd', '/repo', '--json'],
    ]) assert.equal(respond(argv), json, argv.join(' '));
  }
});

test('version flags outside the command position do not request the version', () => {
  for (const argv of [
    [], ['--json'], ['--cwd', '-v'], ['--home', '--version', '--json'], ['--cwd=--version'], ['version'],
    ['--version=1'], ['--help', '--version'], ['status', '-v'], ['--json', '--cwd', '-v', 'doctor', '--version'],
  ]) assert.equal(respond(argv), undefined, argv.join(' '));
  const resolver = ['add-resolver', 'example', '--command', 'node', '--version'];
  assert.deepEqual(splitCommand(['--home', '-v', 'config', ...resolver]), {
    command: 'config', args: ['--home', '-v', ...resolver],
  });
});

test('write sends one line to a callback or a writer', () => {
  class Sink {
    readonly chunks: string[] = [];
    write(data: string): boolean {
      this.chunks.push(data);
      return true;
    }
  }
  for (const line of [text, json]) {
    const received: string[] = [];
    const sink = new Sink();
    write((data) => { received.push(data); }, line);
    write(sink, line);
    assert.deepEqual(received, [`${line}\n`]);
    assert.deepEqual(sink.chunks, [`${line}\n`]);
  }
});
