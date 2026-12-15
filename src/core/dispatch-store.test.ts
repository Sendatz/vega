import assert from 'node:assert/strict';
import { lstat, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { initialDispatch, type DispatchAction, type DispatchRequest, type DispatchState } from './dispatch-state.js';
import { defaultDispatchPath, loadDispatch, updateDispatch } from './dispatch-store.js';

const REPO = 'repo-a';
const HEAD = 'a'.repeat(40);
const fixtures: string[] = [];

async function evidenceDir(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'svega-dispatch-'));
  fixtures.push(path);
  return path;
}

function reserve(owner = 'owner-a', requestId = 'request-a', taskId = 'task-1'): DispatchAction {
  return {
    kind: 'reserve', repo: REPO, owner, generation: 1, requestId, taskId,
    stage: 'implement', observedHead: HEAD, expiresAt: 200, now: 100,
  };
}

function options(evidenceDirPath: string, action: DispatchAction, verifyTarget: (request: DispatchRequest) => Promise<void> = async () => undefined) {
  return { evidenceDir: evidenceDirPath, repo: REPO, action, verifyTarget, clock: () => 100 };
}

async function reserveAndIssue(path: string): Promise<DispatchState> {
  await updateDispatch(options(path, reserve()));
  return (await updateDispatch(options(path, { kind: 'issue', repo: REPO, owner: 'owner-a', generation: 1, requestId: 'request-a', now: 100 }))).state;
}

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe('dispatch store', () => {
  it('uses external evidence and loads only matching valid state', async () => {
    const path = await evidenceDir();
    assert.equal(defaultDispatchPath(path), join(path, 'dispatch.json'));
    assert.equal(await loadDispatch(path, REPO), undefined);
    await assert.rejects(updateDispatch(options(path, { kind: 'handoff', repo: REPO, owner: 'owner-a', generation: 1, nextOwner: 'owner-b' })));
    assert.equal(await loadDispatch(path, REPO), undefined);
    await writeFile(defaultDispatchPath(path), '{');
    await assert.rejects(loadDispatch(path, REPO));
    const malformed = await readFile(defaultDispatchPath(path));
    await assert.rejects(updateDispatch(options(path, reserve())));
    assert.deepEqual(await readFile(defaultDispatchPath(path)), malformed);
    await writeFile(defaultDispatchPath(path), JSON.stringify(initialDispatch('other-repo', 'owner-a')));
    await assert.rejects(loadDispatch(path, REPO));
    const mismatched = await readFile(defaultDispatchPath(path));
    await assert.rejects(updateDispatch(options(path, reserve())));
    assert.deepEqual(await readFile(defaultDispatchPath(path)), mismatched);
  });

  it('rejects malformed state and links through both public functions without changing entries', async () => {
    const path = await evidenceDir();
    const dispatchPath = defaultDispatchPath(path);
    assert.equal(await loadDispatch(path, REPO), undefined);

    await writeFile(dispatchPath, '{');
    const malformed = await readFile(dispatchPath);
    let verifierCalls = 0;
    for (const invoke of [
      () => loadDispatch(path, REPO),
      () => updateDispatch(options(path, reserve(), async () => { verifierCalls += 1; })),
    ]) {
      await assert.rejects(invoke(), (error: unknown) => error instanceof Error && error.message === 'Invalid dispatch state');
    }
    assert.deepEqual(await readFile(dispatchPath), malformed);
    assert.equal(verifierCalls, 0);

    await rm(dispatchPath);
    const target = join(path, 'valid-target.json');
    await writeFile(target, JSON.stringify(initialDispatch(REPO, 'owner-a')));
    await symlink(target, dispatchPath);
    const linkTarget = await readlink(dispatchPath);
    for (const invoke of [
      () => loadDispatch(path, REPO),
      () => updateDispatch(options(path, reserve(), async () => { verifierCalls += 1; })),
    ]) {
      await assert.rejects(invoke(), (error: unknown) => error instanceof Error && error.message === 'Invalid dispatch state');
    }
    assert.equal((await lstat(dispatchPath)).isSymbolicLink(), true);
    assert.equal(await readlink(dispatchPath), linkTarget);
    assert.equal(verifierCalls, 0);

    await rm(dispatchPath);
    const danglingTarget = join(path, 'missing-target.json');
    await symlink(danglingTarget, dispatchPath);
    for (const invoke of [
      () => loadDispatch(path, REPO),
      () => updateDispatch(options(path, reserve(), async () => { verifierCalls += 1; })),
    ]) {
      await assert.rejects(invoke(), (error: unknown) => error instanceof Error && error.message === 'Invalid dispatch state');
    }
    assert.equal((await lstat(dispatchPath)).isSymbolicLink(), true);
    assert.equal(verifierCalls, 0);
  });

  it('serializes competing reservations and issues', async () => {
    const path = await evidenceDir();
    const reservations = await Promise.allSettled([
      updateDispatch(options(path, reserve('owner-a'))),
      updateDispatch(options(path, reserve('owner-b'))),
    ]);
    assert.equal(reservations.filter((result) => result.status === 'fulfilled').length, 1);
    const owner = (await loadDispatch(path, REPO))?.owner;
    assert.ok(owner);
    const issues = await Promise.allSettled([
      updateDispatch(options(path, { kind: 'issue', repo: REPO, owner, generation: 1, requestId: 'request-a', now: 100 })),
      updateDispatch(options(path, { kind: 'issue', repo: REPO, owner, generation: 1, requestId: 'request-a', now: 100 })),
    ]);
    assert.equal(issues.filter((result) => result.status === 'fulfilled').length, 1);
    assert.equal((await loadDispatch(path, REPO))?.requests[0]?.status, 'issued');
  });

  it('preserves bytes on exact replay and verifier failure', async () => {
    const path = await evidenceDir();
    const first = await updateDispatch(options(path, reserve()));
    const before = await readFile(defaultDispatchPath(path));
    const replay = await updateDispatch(options(path, reserve()));
    assert.equal(replay.changed, false);
    assert.deepEqual(await readFile(defaultDispatchPath(path)), before);
    assert.equal(first.changed, true);
    await assert.rejects(updateDispatch(options(path, { kind: 'issue', repo: REPO, owner: 'owner-a', generation: 1, requestId: 'request-a', now: 100 }, async () => { throw new Error('verification failed'); })));
    assert.deepEqual(await readFile(defaultDispatchPath(path)), before);
  });

  it('validates the proposed target under lock and rejects an expired issue', async () => {
    const path = await evidenceDir();
    let now = 100;
    const clock = () => now;
    let verified: DispatchRequest | undefined;
    await updateDispatch({ ...options(path, reserve(), async (request) => { verified = request; }), clock });
    assert.equal(verified?.status, 'reserved');
    let issueVerified = false;
    await assert.rejects(updateDispatch({
      ...options(path, { kind: 'issue', repo: REPO, owner: 'owner-a', generation: 1, requestId: 'request-a', now: 100 }, async (request) => {
        issueVerified = true;
        assert.equal(request.status, 'issued');
        now = 200;
      }),
      clock,
    }));
    assert.equal(issueVerified, true);
    assert.equal((await loadDispatch(path, REPO))?.requests[0]?.status, 'reserved');
    now = 200;
    await assert.rejects(updateDispatch({ ...options(path, { kind: 'issue', repo: REPO, owner: 'owner-a', generation: 1, requestId: 'request-a', now: 100 }), clock }));
    assert.equal((await loadDispatch(path, REPO))?.requests[0]?.status, 'reserved');
    const bytes = await readFile(defaultDispatchPath(path));
    now = 100;
    await assert.rejects(updateDispatch({ ...options(path, reserve('owner-a', 'request-b', 'task-2'), async () => { now = 201; }), clock }));
    assert.deepEqual(await readFile(defaultDispatchPath(path)), bytes);
  });

  it('survives reopen, expiry, handoff, receipt and completion transitions', async () => {
    const path = await evidenceDir();
    const issued = await reserveAndIssue(path);
    assert.equal((await loadDispatch(path, REPO))?.requests[0]?.status, 'issued');
    const expired = await updateDispatch({ ...options(path, { kind: 'expire', repo: REPO, owner: 'owner-a', generation: 1, requestId: 'request-a', now: 200 }), clock: () => 200 });
    assert.equal(expired.state.requests[0]?.status, 'unknown');
    const handed = await updateDispatch(options(path, { kind: 'handoff', repo: REPO, owner: 'owner-a', generation: 1, nextOwner: 'owner-b' }));
    assert.equal(handed.state.generation, 2);
    await assert.rejects(updateDispatch(options(path, { kind: 'confirm', repo: REPO, owner: 'owner-a', generation: 1, requestId: 'request-a', receipt: 'receipt-a' })));
    await updateDispatch(options(path, { kind: 'confirm', repo: REPO, owner: 'owner-b', generation: 2, requestId: 'request-a', receipt: 'receipt-a' }));
    const complete = await updateDispatch(options(path, { kind: 'complete', repo: REPO, owner: 'owner-b', generation: 2, requestId: 'request-a', receipt: 'receipt-a' }));
    assert.equal(complete.state.requests[0]?.status, 'completed');
    assert.equal(issued.requests[0]?.status, 'issued');
  });

  it('does not call the verifier for invalid actions and releases locks after errors', async () => {
    const path = await evidenceDir();
    let calls = 0;
    await assert.rejects(updateDispatch(options(path, { kind: 'issue', repo: REPO, owner: 'owner-a', generation: 1, requestId: 'missing', now: 100 }, async () => { calls += 1; })));
    assert.equal(calls, 0);
    await assert.rejects(updateDispatch(options(path, reserve(), async () => { throw new Error('failed'); })));
    await updateDispatch(options(path, reserve()));
  });
});
