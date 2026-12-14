export function assertExpectedSource(env: NodeJS.ProcessEnv, prNumber: number, checkedOutSha: string, reviewedSha: string): void {
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
    throw new Error('SVEGA_PR_NUMBER must be a positive safe integer.');
  }
  if (env.SVEGA_PR_NUMBER !== String(prNumber)) throw new Error(`SVEGA_PR_NUMBER must be the canonical number of PR ${prNumber}.`);
  const expected = env.SVEGA_PR_HEAD_SHA;
  if (typeof expected !== 'string' || expected === '') throw new Error('SVEGA_PR_HEAD_SHA is required.');
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(expected) || /^0+$/.test(expected)) {
    throw new Error('SVEGA_PR_HEAD_SHA must be a full nonzero commit object ID.');
  }
  if (expected !== checkedOutSha) throw new Error('SVEGA_PR_HEAD_SHA does not match the checked out commit.');
  if (expected !== reviewedSha) throw new Error('SVEGA_PR_HEAD_SHA does not match the reviewed head.');
}
