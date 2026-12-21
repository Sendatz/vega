import assert from 'node:assert/strict';

import { mkdirSync } from 'node:fs';

import { join } from 'node:path';

import { test } from 'node:test';

import { fixture, invoke } from './cli-ext.test.fixture.js';

test('grouped help, help --all, bare svega, status, doctor pack warn, and init Next line', async (t) => {
  const { cwd, home, root, git } = fixture(t);
  const outside = join(root, 'outside');
  mkdirSync(outside);

  const primaryHelp = await invoke('--help', '--cwd', outside, '--home', home);
  assert.equal(primaryHelp.code, 0, primaryHelp.stderr);
  const primaryVerbs = primaryHelp.stdout.split('\n').filter((line) => /^  [a-z]/.test(line));
  assert.equal(primaryVerbs.length, 7);

  const bareOutside = await invoke('--cwd', outside, '--home', home);
  assert.equal(bareOutside.code, 0, bareOutside.stderr);
  assert.equal(bareOutside.stdout, primaryHelp.stdout);

  const allHelpJson = await invoke('help', '--all', '--json', '--cwd', outside, '--home', home);
  assert.equal(allHelpJson.code, 0, allHelpJson.stderr);
  const helpData = JSON.parse(allHelpJson.stdout);
  assert.deepEqual(helpData.primary, ['init', 'doctor', 'status', 'check', 'pack', 'trust', 'task']);
  const commandNames = (helpData.commands as { name: string }[]).map(({ name }) => name);
  assert.equal(commandNames.length - 1, 33);
  assert.ok(commandNames.includes('audit-architecture'));
  const architectureHelp = (helpData.commands as { name: string; group: string; usage: string }[])
    .find(({ name }) => name === 'audit-architecture');
  assert.equal(architectureHelp?.group, 'checks');
  assert.equal(architectureHelp?.usage, '--policy <json-file> --base <rev> [--head <rev>]');

  const allHelpText = await invoke('help', '--all', '--cwd', outside, '--home', home);
  assert.equal(allHelpText.code, 0, allHelpText.stderr);
  for (const heading of ['Setup', 'Repository', 'Checks', 'Tasks', 'Automation', 'Advanced']) {
    assert.ok(allHelpText.stdout.includes(`\n${heading}\n`), `help --all missing group heading ${heading}`);
  }
  for (const retiredHeading of ['Start', 'Gate', 'Work', 'Plumbing']) {
    assert.ok(!allHelpText.stdout.includes(`\n${retiredHeading}\n`), `help --all must not contain ${retiredHeading}`);
  }
  assert.ok(!allHelpText.stdout.toLowerCase().includes('ketchup'));
  for (const cmd of helpData.commands as { name: string }[]) {
    assert.ok(allHelpText.stdout.includes(`  ${cmd.name}`), `help --all missing ${cmd.name}`);
  }

  const helpCheck = await invoke('help', 'check', '--cwd', outside, '--home', home);
  const checkHelp = await invoke('check', '--help', '--cwd', outside, '--home', home);
  assert.equal(helpCheck.stdout, checkHelp.stdout);

  const unknown = await invoke('does-not-exist', '--cwd', outside, '--home', home);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /Run: svega help --all/);

  const bareInside = await invoke('--cwd', cwd, '--home', home);
  assert.equal(bareInside.code, 0, bareInside.stderr);
  assert.match(bareInside.stdout, /^Vega · /);
  assert.match(bareInside.stdout, /Check setup\s+Built-in checks only/);
  assert.match(bareInside.stdout, /Open   none/);
  assert.match(bareInside.stdout, /Next   svega pack generate/);
  assert.equal(git('status', '--porcelain').toString().trim(), '');

  const doctor = await invoke('doctor', '--cwd', cwd, '--home', home, '--json');
  assert.equal(doctor.code, 0, doctor.stderr);
  const doctorData = JSON.parse(doctor.stdout);
  const packsCheck = doctorData.checks.find((c: { id: string }) => c.id === 'packs');
  assert.equal(packsCheck?.status, 'warn');
  assert.match(String(packsCheck?.message), /svega pack generate/);

  mkdirSync(join(home, '.claude'));
  const initRes = await invoke('init', '--cwd', cwd, '--home', home);
  assert.equal(initRes.code, 0, initRes.stderr);
  assert.match(initRes.stdout, /Next: open this repository in claude and type \/svega/);
});
