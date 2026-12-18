import type { FeatureOracle } from '../core/feature-oracle.js';
import { ambientEnv } from '../core/signing-env.js';
import type { FeatureMapEntry, VerifyDriverSpec } from '../types.js';
import { blocked, evidenceOf, type FeatureDriverEvidence } from './driver-evidence.js';
import { withFeatureCheckout } from './feature-checkout.js';
import type { ReadinessClock } from './feature-ready.js';
import { runFeatureSession } from './feature-session.js';
import { prepareFeatureWorkspace } from './feature-workspace.js';

type FeatureRunInput = Parameters<typeof withFeatureCheckout>[0] & {
  readonly entry: FeatureMapEntry;
  readonly driver: VerifyDriverSpec;
  readonly oracle: FeatureOracle;
  readonly readinessClock?: ReadinessClock;
};

export async function runFeature(input: FeatureRunInput): Promise<FeatureDriverEvidence> {
  const { entry, driver, oracle } = input;
  const checkout = await withFeatureCheckout(input, async (tree) => {
    const environment = await prepareFeatureWorkspace({
      tree, runDir: input.runDir, baseSha: input.baseSha, headSha: input.headSha,
      featureId: entry.id, scenario: entry.scenario, envTemplate: driver.envTemplate, path: ambientEnv().PATH,
    });
    const session = await runFeatureSession({ ...input, environment, tree });
    return { session, workdir: environment.featureDir, port: environment.port };
  });
  if (checkout.kind === 'blocked') return blocked(entry, checkout.reason);
  const expected = oracle.expected === undefined ? {} : { expected: oracle.expected };
  if (checkout.kind === 'failed') {
    return evidenceOf(entry, { status: 'fail', reasons: checkout.reasons, ...expected, steps: {}, artifacts: [] });
  }

  const { session, workdir, port } = checkout.value;
  const reasons = [...session.reasons, ...checkout.reasons];
  const reproduced = input.operation === 'baseline' && session.matchedBefore
    && session.steps.exercise?.exitCode === 1 && reasons.length === 1
    && reasons[0]?.startsWith('Exercise exited with 1:');
  return evidenceOf(entry, {
    status: reasons.length === 0 ? 'pass' : 'fail',
    reasons, ...expected,
    ...(session.observed === undefined ? {} : { observed: session.observed }),
    workdir, port, steps: session.steps, artifacts: session.artifacts,
    ...(reproduced ? { reproduced: true } : {}),
  });
}
