import { callerSnapshot } from './caller-snapshot.js';
import { withCandidate } from './candidate.js';
import { testedTreeChanged } from './feature-tree-state.js';

interface FeatureCheckoutInput {
  readonly repoRoot: string;
  readonly runDir: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly operation: 'change' | 'baseline';
}

type FeatureCheckoutResult<T> =
  | { readonly kind: 'blocked'; readonly reason: string }
  | { readonly kind: 'failed'; readonly reasons: readonly string[] }
  | { readonly kind: 'completed'; readonly value: T; readonly reasons: readonly string[] };

function message(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : 'Unknown error';
}

export async function withFeatureCheckout<T>(
  input: FeatureCheckoutInput,
  use: (tree: string) => Promise<T>,
): Promise<FeatureCheckoutResult<T>> {
  const { repoRoot, runDir, operation } = input;
  const reasons: string[] = [];
  const inspectCaller = () => callerSnapshot(repoRoot).catch((error: unknown) => {
    reasons.push(`Could not inspect the target worktree: ${message(error)}`);
  });
  const before = await inspectCaller();
  if (before === undefined) return { kind: 'failed', reasons };
  if (operation === 'baseline' && !before.clean) {
    return { kind: 'blocked', reason: 'A baseline run needs a clean target worktree; commit or move uncommitted changes first.' };
  }

  const revision = operation === 'baseline' ? input.baseSha : input.headSha;
  let result: FeatureCheckoutResult<T> | undefined;
  try {
    await withCandidate({
      repoRoot, cacheRoot: runDir, baseSha: revision, trunkSha: revision, headSha: revision, materialize: true,
    }, async ({ repoRoot: tree }) => {
      try {
        result = { kind: 'completed', value: await use(tree), reasons };
      } catch (error) {
        reasons.push(`Driver run failed: ${message(error)}`);
        result = { kind: 'failed', reasons };
      }
      const after = await inspectCaller();
      if (after !== undefined && after.fingerprint !== before.fingerprint) {
        reasons.push('Driver modified the target worktree.');
      }
      if (await testedTreeChanged(tree, revision)) reasons.push('Driver modified the target worktree checkout under test.');
    });
  } catch (error) {
    const action = result === undefined ? 'create' : 'remove';
    reasons.push(`Could not ${action} the tested tree: ${message(error)}`);
  }
  return result ?? { kind: 'failed', reasons };
}
