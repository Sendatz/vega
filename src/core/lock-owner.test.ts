import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createLockOwners, type LockOwners } from './lock-owner.js';
import { acquireLock, listStaleLocks, releaseLock } from './lock.js';

const OWNER = 4242;
const BOOT = '11111111-2222-3333-4444-555555555555';
const DOMAIN = `v1 ${BOOT} pid:[1] time:[1]`;
const CLAIM = `${DOMAIN} 500`;
const MASKED_BOOT = CLAIM.replace(BOOT, '-');
const EARLIER_BOOT = CLAIM.replace('1111', '9999');
const OWNER_FILE = `${OWNER}-00000000-0000-4000-8000-000000000001.pid`;
const NEXT_OWNER_FILE = `${OWNER + 1}-00000000-0000-4000-8000-000000000002.pid`;

const stat = (pid: number, start: string, comm = 'node'): string =>
  `${pid} (${comm}) S ${Array.from({ length: 18 }, () => '1').join(' ')} ${start} 0 0\n`;

const [EXT4, XFS, BTRFS, F2FS, NFS, PROC, TMPFS] = [0xef53, 0x58465342, 0x9123683e, 0xf2f52010, 0x6969, 0x9fa0, 0x01021994];
const on = (storage: number, bootId = PROC) => ({ fsType: (path: string) => path.startsWith('/proc/') ? bootId : storage });

interface Synthetic {
  readonly platform?: NodeJS.Platform;
  readonly alive?: (pid: number) => boolean;
  readonly proc?: Readonly<Record<string, string | undefined>>;
  readonly onRead?: (path: string) => void;
  readonly fsType?: (path: string) => number;
}

function synthetic({ platform = 'linux', alive = () => true, proc = {}, onRead = () => {}, fsType = on(NFS).fsType }: Synthetic = {}): LockOwners {
  const files: Readonly<Record<string, string | undefined>> = {
    'sys/kernel/random/boot_id': `${BOOT}\n`,
    'self/ns/pid': 'pid:[1]',
    'self/ns/time': 'time:[1]',
    'self/stat': stat(process.pid, '700'),
    'self/status': `Name:\tnode\nNSpid:\t${process.pid}\nThreads:\t1\n`,
    [`${OWNER}/stat`]: stat(OWNER, '900'),
    ...proc,
  };
  const read = (path: string): string => {
    onRead(path);
    const content = files[path.replace('/proc/', '')];
    if (content === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return content;
  };
  return createLockOwners({ platform, pid: process.pid, pidIsAlive: alive, read, link: read, fsType });
}

function lockDirectory(context: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'svega-lock-owner-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function plant(locks: string, claim: string, ownerFile = OWNER_FILE): string {
  const path = join(locks, 'job.lock');
  mkdirSync(path);
  writeFileSync(join(path, ownerFile), claim);
  return path;
}

async function assertReclaimed(context: TestContext, claim: string, owners: LockOwners): Promise<void> {
  const locks = lockDirectory(context);
  const path = plant(locks, claim);
  assert.deepEqual(await listStaleLocks(locks, owners), [path]);
  const held = await acquireLock(locks, 'job', { owners });
  assert.deepEqual(readdirSync(path), [held.ownerFile]);
  await releaseLock(held);
  assert.deepEqual(readdirSync(locks), []);
}

async function assertHeld(context: TestContext, claim: string, owners: LockOwners): Promise<void> {
  const locks = lockDirectory(context);
  const path = plant(locks, claim);
  assert.deepEqual(await listStaleLocks(locks, owners), []);
  await assert.rejects(acquireLock(locks, 'job', { owners }), { message: `Lock job is held by PID ${OWNER}` });
  assert.deepEqual(readdirSync(locks), ['job.lock']);
  assert.equal(readFileSync(join(path, OWNER_FILE), 'utf8'), claim);
}

for (const [name, comm] of [['plain', 'node'], ['hostile', 'a) S 1 (b) 9']] as const) {
  test(`a lock is reclaimed when a process with a ${name} name reused the owner PID`, (context) =>
    assertReclaimed(context, CLAIM, synthetic({ proc: { [`${OWNER}/stat`]: stat(OWNER, '900', comm) } })));
}

for (const [order, start] of [['lower', '100'], ['higher', '900']] as const) {
  test(`a lock is reclaimed when the reused PID has a ${order} start tick`, (context) =>
    assertReclaimed(context, CLAIM, synthetic({ proc: { [`${OWNER}/stat`]: stat(OWNER, start) } })));
}

test('a lock is reclaimed on a kernel without time namespaces when the owner PID was reused', (context) =>
  assertReclaimed(context, `v1 ${BOOT} pid:[1] - 500`, synthetic({ proc: { 'self/ns/time': undefined } })));

const gone = (): boolean => false;
const reclaimedWhenDead: readonly (readonly [string, string, Synthetic])[] = [
  ['versioned owner in this namespace', CLAIM, {}],
  ['legacy owner on Linux', '', {}],
  ['legacy owner without /proc', '', { platform: 'darwin' }],
];
for (const [name, claim, host] of reclaimedWhenDead) {
  test(`a dead ${name} is reclaimed`, (context) => assertReclaimed(context, claim, synthetic({ ...host, alive: gone })));
}

test('a lock from an earlier boot on local storage stays held whether or not its PID is visible', async (context) => {
  for (const storage of [EXT4, XFS, BTRFS, F2FS]) {
    for (const claim of [EARLIER_BOOT, `${EARLIER_BOOT} local`]) {
      await assertHeld(context, claim, synthetic(on(storage)));
      await assertHeld(context, claim, synthetic({ ...on(storage), alive: gone }));
    }
  }
});

const ownerStat = (content: string | undefined): Synthetic => ({ proc: { [`${OWNER}/stat`]: content } });
const selfStatus = (content: string): Synthetic => ({ proc: { 'self/status': content } });
const heldWhileAlive: readonly (readonly [string, string, Synthetic])[] = [
  ['the recorded owner still runs', CLAIM, ownerStat(stat(OWNER, '500'))],
  ['the recorded owner still runs under a masked boot ID', MASKED_BOOT, { ...on(EXT4, TMPFS), ...ownerStat(stat(OWNER, '500')) }],
  ['an older version wrote it', '', {}],
  ['the live process is hidden', CLAIM, ownerStat(undefined)],
  ['the live process status is malformed', CLAIM, ownerStat(`${OWNER} (node) S 1`)],
  ['the live process status names another PID', CLAIM, ownerStat(stat(OWNER + 1, '900'))],
  ['/proc belongs to an outer PID namespace', CLAIM, selfStatus(`NSpid:\t9000\t${process.pid}\n`)],
  ['/proc does not report its PID namespace', CLAIM, selfStatus('Name:\tnode\n')],
];
for (const [name, claim, host] of heldWhileAlive) {
  test(`a lock is held when ${name}`, (context) => assertHeld(context, claim, synthetic(host)));
}

const heldRegardless: readonly (readonly [string, string, Synthetic])[] = [
  ['another boot', CLAIM.replace('1111', '9999'), on(EXT4)],
  ['another boot read from remote storage', EARLIER_BOOT, on(NFS)],
  ['another boot on a nested remote mount', EARLIER_BOOT, { fsType: (path) => path.endsWith(OWNER_FILE) ? NFS : on(EXT4).fsType(path) }],
  ['another boot and a masked local boot ID', EARLIER_BOOT, on(EXT4, TMPFS)],
  ['the same masked boot ID', MASKED_BOOT, on(EXT4, TMPFS)],
  ['a masked owner boot ID', MASKED_BOOT, on(EXT4)],
  ['a masked local boot ID that matches', CLAIM, on(EXT4, TMPFS)],
  ['a local boot ID of unknown origin', MASKED_BOOT, { fsType() { throw new Error('unsupported'); } }],
  ['another PID namespace', CLAIM.replace('pid:[1]', 'pid:[2]'), on(EXT4)],
  ['another time namespace', CLAIM.replace('time:[1]', 'time:[2]'), {}],
  ['a truncated claim', DOMAIN, {}],
  ['trailing claim data', `${CLAIM} 1`, {}],
  ['a non-canonical start', `${DOMAIN} 0500`, {}],
  ['an unknown claim version', CLAIM.replace('v1', 'v2'), {}],
  ['an unreadable local boot ID', CLAIM, { proc: { 'sys/kernel/random/boot_id': undefined } }],
  ['a Linux claim read without /proc', CLAIM, { platform: 'darwin' }],
];
for (const [name, claim, host] of heldRegardless) {
  test(`a lock with ${name} is held whether or not its PID is visible`, async (context) => {
    await assertHeld(context, claim, synthetic(host));
    await assertHeld(context, claim, synthetic({ ...host, alive: gone }));
  });
}

test('an owner whose evidence cannot be read is never gone', () => {
  for (const alive of [true, false]) {
    assert.equal(synthetic({ alive: () => alive }).isGone(OWNER, () => undefined), false);
  }
});

test('only a live lock with our own PID and claim is held without reading process status or a start time', () => {
  for (const [pid, claim, gone, reads] of [[process.pid, `${DOMAIN} 700`, false, 0], [process.pid, CLAIM, true, 2], [OWNER, `${DOMAIN} 700`, true, 2]] as const) {
    let counted = 0;
    const proc = { [`${process.pid}/stat`]: stat(process.pid, '700') };
    const owners = synthetic({ proc, onRead(path) { if (/\/(?:status|\d+\/stat)$/.test(path)) counted += 1; } });
    assert.deepEqual([owners.isGone(pid, () => claim), counted], [gone, reads]);
  }
});

test('acquire records its owner and caches the identity only once it is valid', async (context) => {
  const locks = lockDirectory(context);
  let ready = false;
  let reads = 0;
  const owners = synthetic({ onRead() { reads += 1; if (!ready) throw new Error('not ready'); } });
  const recorded: string[] = [];
  const readCounts: number[] = [];
  for (const nextReady of [false, true, true]) {
    ready = nextReady;
    reads = 0;
    const held = await acquireLock(locks, 'job', { owners });
    recorded.push(readFileSync(join(held.path, held.ownerFile), 'utf8'));
    readCounts.push(reads);
    await releaseLock(held);
  }
  assert.deepEqual(recorded, ['', `${DOMAIN} 700`, `${DOMAIN} 700`]);
  assert.deepEqual(readCounts, [1, 4, 0]);
});

test('only the first acquire checks a filesystem type, and only for the boot ID', async (context) => {
  for (const bootId of [PROC, TMPFS]) {
    const locks = lockDirectory(context);
    const checked: string[] = [];
    const owners = synthetic({ fsType(path) { checked.push(path); return on(EXT4, bootId).fsType(path); } });
    for (let round = 0; round < 4; round += 1) await releaseLock(await acquireLock(locks, 'job', { owners }));
    plant(locks, EARLIER_BOOT);
    assert.deepEqual(await listStaleLocks(locks, owners), []);
    await assert.rejects(acquireLock(locks, 'job', { owners }), { message: `Lock job is held by PID ${OWNER}` });
    assert.deepEqual(checked, ['/proc/sys/kernel/random/boot_id']);
  }
});

test('acquire records a verified boot ID and hides a masked one', async (context) => {
  for (const [host, claim] of [[on(EXT4), `${DOMAIN} 700`], [on(EXT4, TMPFS), 'v1 - pid:[1] time:[1] 700']] as const) {
    const held = await acquireLock(lockDirectory(context), 'job', { owners: synthetic(host) });
    assert.equal(readFileSync(join(held.path, held.ownerFile), 'utf8'), claim);
  }
});

test('acquire never reads /proc on other platforms', async (context) => {
  const locks = lockDirectory(context);
  const owners = synthetic({ platform: 'darwin', onRead() { throw new Error('unexpected read'); } });
  const held = await acquireLock(locks, 'job', { owners });
  assert.equal(readFileSync(join(held.path, held.ownerFile), 'utf8'), '');
  await releaseLock(held);
});

const PHASES = ['boot ID filesystem probe', 'liveness probe', 'start time read'] as const;
for (const phase of PHASES) {
  test(`a new owner that replaces the lock during the ${phase} keeps it`, async (context) => {
    const locks = lockDirectory(context);
    const path = plant(locks, CLAIM);
    const reached: string[] = [];
    let replaced = false;
    const reach = (current: typeof phase): void => {
      if (replaced) return;
      reached.push(current);
      if (current !== phase) return;
      replaced = true;
      rmSync(path, { recursive: true });
      plant(locks, CLAIM, NEXT_OWNER_FILE);
    };
    const owners = synthetic({
      alive(pid) {
        reach('liveness probe');
        return pid !== OWNER || phase !== 'liveness probe';
      },
      onRead(file) { if (file === `/proc/${OWNER}/stat`) reach('start time read'); },
      fsType(file) {
        if (file === '/proc/sys/kernel/random/boot_id') reach('boot ID filesystem probe');
        return on(NFS).fsType(file);
      },
    });
    await assert.rejects(acquireLock(locks, 'job', { owners }), { message: `Lock job is held by PID ${OWNER + 1}` });
    assert.equal(replaced, true);
    assert.deepEqual(reached, PHASES.slice(0, PHASES.indexOf(phase) + 1));
    assert.deepEqual(readdirSync(path), [NEXT_OWNER_FILE]);
  });
}
