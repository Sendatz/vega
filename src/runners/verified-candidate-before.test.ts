import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { checkVerifiedCandidate, issueVerifiedCandidate, type VerifiedCandidateOptions } from './verified-candidate.js';
import { fixture, spawns, type Driver } from './verified-candidate.test.fixture.js';

const swapScript = `
import { mkdirSync, readdirSync, renameSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
const [target, replacement, link, ...kept] = process.argv.slice(2);
renameSync(target, target + '.moved');
mkdirSync(join(replacement, ...kept), { recursive: true });
for (const name of readdirSync(target + '.moved')) {
  if (name !== kept[0]) renameSync(join(target + '.moved', name), join(replacement, name));
}
if (link === 'link') symlinkSync(replacement, target);
`;

async function files(directory: string): Promise<readonly string[]> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  return entries.filter((entry) => !entry.isDirectory()).map((entry) => join(entry.parentPath, entry.name));
}

test('O3 writes nothing into a cache directory replaced during observation', async () => {
  const { options, parent, driver, spawnLog } = await fixture();
  const swap = join(parent, 'swap.mjs');
  const swapSh = join(parent, 'swap.sh');
  await writeFile(swap, swapScript);
  await writeFile(swapSh, [
    'PATH=/usr/bin:/bin',
    'target="$1"; replacement="$2"; link="$3"; shift 3',
    'mv "$target" "$target.moved"',
    'kept_first="${1-}"',
    'rel=""',
    'for part in "$@"; do rel="${rel:+$rel/}$part"; done',
    'mkdir -p "$replacement${rel:+/$rel}"',
    'for item in "$target.moved"/* "$target.moved"/.[!.]* "$target.moved"/..?*; do',
    '  [ -e "$item" ] || [ -L "$item" ] || continue',
    '  base="${item##*/}"',
    '  [ "$base" = "$kept_first" ] && continue',
    '  mv "$item" "$replacement/$base"',
    'done',
    '[ "$link" = link ] && ln -s "$replacement" "$target" || true',
    '',
  ].join('\n'));
  const chain = ['verified-candidates', options.headSha, 'blobs'];
  const cases = [
    [0, 'directory'], [1, 'link'], [1, 'directory'], [2, 'link'], [2, 'directory'], [3, 'link'], [3, 'directory'],
  ] as const;
  for (const [depth, link] of cases) {
    const name = `${depth}-${link}`;
    const cacheRoot = join(parent, `cache-${name}`);
    const target = join(cacheRoot, ...chain.slice(0, depth));
    const replacement = link === 'link' ? join(parent, `outside-${name}`) : target;
    const command = process.platform !== 'win32'
      ? ['/bin/sh', swapSh, target, replacement, link, ...chain.slice(depth)].map((part) => JSON.stringify(part)).join(' ')
      : [process.execPath, swap, target, replacement, link, ...chain.slice(depth)].map((part) => JSON.stringify(part)).join(' ');
    const drivers = [{ ...driver, exercise: `${command} && ${driver.exercise}` }];
    const result = await issueVerifiedCandidate({ ...options, cacheRoot, drivers });
    assert.equal(result.valid, false, name);
    assert.match(result.reasons.join('\n'), /Cache (directory was replaced|path is not a plain directory)/, name);
    assert.equal(result.receiptPath, undefined, name);
    const written = await files(join(replacement, ...chain.slice(depth)));
    assert.deepEqual(written, [], name);
  }
  assert.equal((await spawns(spawnLog)).length, cases.length);
});

const approvedBefore = '{"state":"broken","extra":true}';

function withBefore(driver: Driver, before: string): Driver {
  return { ...driver, envTemplate: { ...driver.envTemplate, SVEGA_BEFORE_JSON: before } };
}

test('G4c keeps the approved failing before-run next to the after success and reloads both', async () => {
  const { options, driver, spawnLog } = await fixture();
  const bug = { ...options, bug: true, drivers: [withBefore(driver, approvedBefore)] };
  const result = await issueVerifiedCandidate(bug);
  assert.deepEqual(result.reasons, []);
  assert.deepEqual((await spawns(spawnLog)).map(({ state }) => state), ['fixed', 'broken']);
  assert.deepEqual(await checkVerifiedCandidate(bug), result);
  assert.deepEqual(await checkVerifiedCandidate({ ...bug, bug: false }), result);
  assert.equal((await spawns(spawnLog)).length, 2);

  const receiptPath = result.receiptPath ?? '';
  const original = await readFile(receiptPath, 'utf8');
  const reasonsFor = async (change: Partial<VerifiedCandidateOptions>): Promise<string> =>
    (await checkVerifiedCandidate({ ...bug, ...change })).reasons.join('\n');
  assert.match(await reasonsFor({ bug: false, drivers: [driver] }), /before-run that policy does not call for/);
  assert.match(await reasonsFor({ drivers: [withBefore(driver, '{"state":"other"}')] }), /before-run differs/);
  const stored = JSON.parse(original) as { observations: { before?: { artifacts: { ref: string }[] } }[] };
  const ref = stored.observations[0]?.before?.artifacts[0]?.ref ?? '';
  assert.equal(await readFile(join(dirname(receiptPath), ref), 'utf8'), 'screen: broken');
  delete stored.observations[0]?.before;
  await writeFile(receiptPath, JSON.stringify(stored));
  assert.match(await reasonsFor({}), /no failing before-run/);
});

test('G4c applies to a trusted before observation even when the change is not labeled a bug', async () => {
  const { options, driver, spawnLog } = await fixture();
  const result = await issueVerifiedCandidate({ ...options, drivers: [withBefore(driver, approvedBefore)] });
  assert.equal(result.valid, true, result.reasons.join(' '));
  assert.equal((await spawns(spawnLog)).length, 2);
});

test('G4c declines before spawning without a usable approved before observation', async () => {
  const { options, driver, feature, spawnLog } = await fixture();
  const { scenario: _scenario, ...unscoped } = feature;
  const cases: readonly [Partial<VerifiedCandidateOptions>, RegExp][] = [
    [{ bug: true }, /approved before observation/],
    [{ drivers: [withBefore(driver, '{no')] }, /approved before observation/],
    [{ drivers: [withBefore(driver, '{"state":"fixed","extra":true}')] }, /approved before observation/],
    [{ bug: true, drivers: [withBefore(driver, approvedBefore)], featureMap: [unscoped] }, /named scenario/],
  ];
  for (const [change, reason] of cases) {
    const result = await issueVerifiedCandidate({ ...options, ...change });
    assert.match(result.reasons.join('\n'), reason);
    assert.equal(existsSync(spawnLog), false);
  }
});

test('G4c declines an unreproduced failure and skips the before-run after a failed exercise', async () => {
  const { options, driver, spawnLog } = await fixture();
  const other = await issueVerifiedCandidate({ ...options, drivers: [withBefore(driver, '{"state":"other"}')] });
  assert.match(other.reasons.join('\n'), /does not match the approved before observation/);
  assert.equal(other.receiptPath, undefined);
  await rm(spawnLog);
  const broken = await fixture({ 'src/app.txt': 'wrong\n' });
  const failed = await issueVerifiedCandidate({
    ...broken.options, drivers: [withBefore(broken.driver, approvedBefore)],
  });
  assert.equal(failed.valid, false);
  assert.deepEqual((await spawns(broken.spawnLog)).map(({ state }) => state), ['wrong']);
});

test('G4d creates nothing through a cache child that redirects into the target checkout', async () => {
  const { options, root, spawnLog } = await fixture();
  const target = join(root, 'redirected');
  await mkdir(target);
  const children = [
    ['runs'], ['verified-candidates'], ['verified-candidates', options.headSha],
    ['verified-candidates', options.headSha, 'blobs'],
  ];
  for (const destination of [target, join(target, 'dangling')]) {
    for (const [index, child] of children.entries()) {
      const cacheRoot = join(dirname(root), `cache-${index}-${destination === target ? 'live' : 'dangling'}`);
      const link = join(cacheRoot, ...child);
      await mkdir(dirname(link), { recursive: true });
      await symlink(destination, link);
      const result = await issueVerifiedCandidate({ ...options, cacheRoot });
      assert.equal(result.valid, false, child.join('/'));
      assert.match(result.reasons.join('\n'), /Cache path is not a plain directory/, child.join('/'));
      assert.deepEqual(await readdir(target), [], child.join('/'));
      assert.equal(existsSync(spawnLog), false, child.join('/'));
    }
  }
});

test('G4d accepts a selected cache root that links to another external directory', async () => {
  const { options, parent } = await fixture();
  await mkdir(join(parent, 'external', 'runs'), { recursive: true });
  await symlink(join(parent, 'external'), join(parent, 'linked-cache'));
  const linked = { ...options, cacheRoot: join(parent, 'linked-cache') };
  const result = await issueVerifiedCandidate(linked);
  assert.equal(result.valid, true, result.reasons.join(' '));
  assert.equal(result.receiptPath, join(parent, 'external', 'verified-candidates', options.headSha, 'receipt.json'));
  assert.deepEqual(await checkVerifiedCandidate(linked), result);
});

const expecting = (driver: Driver, expected: string, before?: string): Driver => ({
  ...driver,
  envTemplate: { SVEGA_EXPECTED_JSON: expected, ...(before === undefined ? {} : { SVEGA_BEFORE_JSON: before }) },
});

test('G4e declines before spawning when an approved number cannot be compared exactly', async () => {
  const { options, driver, spawnLog } = await fixture();
  const exact = '{"extra":true,"state":"fixed"}';
  const cases: readonly [Driver, RegExp][] = [
    [expecting(driver, '{"id":9007199254740993}'), /expected JSON has a number that cannot be compared exactly/],
    [expecting(driver, '[[1e400]]'), /expected JSON has a number that cannot be compared exactly/],
    [expecting(driver, exact, '{"id":1e-400}'), /before observation has a number that cannot be compared exactly/],
  ];
  for (const [changed, reason] of cases) {
    const result = await issueVerifiedCandidate({ ...options, drivers: [changed] });
    assert.equal(result.valid, false, String(reason));
    assert.match(result.reasons.join('\n'), reason);
    assert.equal(result.receiptPath, undefined);
    assert.equal(existsSync(spawnLog), false, String(reason));
  }
});

test('G4e reuses a receipt for an equal spelling and never for a number that only rounds to it', async () => {
  const { options, driver } = await fixture();
  const exercise = `printf '{"rate":0.100,"id":"9007199254740993"}' > "$SVEGA_OBSERVED_JSON"`;
  const rated = (rate: string): VerifiedCandidateOptions => ({
    ...options,
    drivers: [{ ...expecting(driver, `{"id":"9007199254740993","rate":${rate}}`), exercise, evidenceGlob: [] }],
  });
  const issuedResult = await issueVerifiedCandidate(rated('0.1'));
  assert.equal(issuedResult.valid, true, issuedResult.reasons.join(' '));
  assert.deepEqual(await checkVerifiedCandidate(rated('1e-1')), issuedResult);
  const rounded = await checkVerifiedCandidate(rated('0.10000000000000000555'));
  assert.equal(rounded.valid, false);
  assert.match(rounded.reasons.join('\n'), /cannot be compared exactly/);
  assert.equal(rounded.receiptPath, undefined);
});
