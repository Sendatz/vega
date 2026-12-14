import { join } from 'node:path';
import { withoutReceiptSigningKeys } from '../core/signing-env.js';
import type { VerifyDriverSpec } from '../types.js';

export interface FeatureEnvironmentInput {
  readonly featureDir: string;
  readonly tree: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly featureId: string;
  readonly scenario: string | undefined;
  readonly port: number;
  readonly envTemplate: VerifyDriverSpec['envTemplate'];
  readonly path: string | undefined;
}

export interface FeatureEnvironment {
  readonly workdir: string;
  readonly tmpDir: string;
  readonly evidenceDir: string;
  readonly serviceEvidenceDir: string;
  readonly observedPath: string;
  readonly env: NodeJS.ProcessEnv;
  readonly serviceEnv: NodeJS.ProcessEnv;
  readonly exerciseEnv: NodeJS.ProcessEnv;
}

export function featureEnvironment(input: FeatureEnvironmentInput): FeatureEnvironment {
  const workdir = join(input.featureDir, 'work');
  const tmpDir = join(input.featureDir, 'tmp');
  const evidenceDir = join(input.featureDir, 'evidence');
  const serviceEvidenceDir = join(input.featureDir, 'service-evidence');
  const observedPath = join(evidenceDir, 'observed.json');
  const { SVEGA_OBSERVED_JSON: _observed, ...template } = input.envTemplate ?? {};
  const env = withoutReceiptSigningKeys({
    ...(input.path === undefined ? {} : { PATH: input.path }),
    ...template,
    HOME: workdir,
    TMPDIR: tmpDir,
    SVEGA_REPO_ROOT: input.tree,
    SVEGA_BASE_SHA: input.baseSha,
    SVEGA_HEAD_SHA: input.headSha,
    SVEGA_FEATURE_ID: input.featureId,
    SVEGA_SCENARIO: input.scenario ?? '',
    SVEGA_WORKDIR: workdir,
    SVEGA_TMP_DIR: tmpDir,
    SVEGA_DB_PATH: join(tmpDir, 'state.db'),
    SVEGA_PORT: String(input.port),
    SVEGA_EVIDENCE_DIR: evidenceDir,
  });
  return {
    workdir,
    tmpDir,
    evidenceDir,
    serviceEvidenceDir,
    observedPath,
    env,
    serviceEnv: { ...env, SVEGA_EVIDENCE_DIR: serviceEvidenceDir },
    exerciseEnv: { ...env, SVEGA_OBSERVED_JSON: observedPath },
  };
}
