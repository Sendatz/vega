import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { featureEnvironment, type FeatureEnvironment, type FeatureEnvironmentInput } from './feature-environment.js';

type FeatureWorkspaceInput = Omit<FeatureEnvironmentInput, 'featureDir' | 'port'> & {
  readonly runDir: string;
  readonly reservePort?: () => Promise<number>;
};

type FeatureWorkspace = FeatureEnvironment & { readonly featureDir: string; readonly port: number };

function safeName(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 48) || 'feature';
}

async function freePort(): Promise<number> {
  const server = createServer();
  try {
    await new Promise<void>((ready, failed) => {
      server.once('error', failed);
      server.listen(0, '127.0.0.1', ready);
    });
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('Could not reserve a local port.');
    return address.port;
  } finally {
    await new Promise<void>((closed) => server.close(() => closed()));
  }
}

export async function prepareFeatureWorkspace(input: FeatureWorkspaceInput): Promise<FeatureWorkspace> {
  const featureDir = await mkdtemp(join(input.runDir, `${safeName(input.featureId)}-`));
  try {
    const port = await (input.reservePort ?? freePort)();
    const environment = featureEnvironment({ ...input, featureDir, port });
    const { workdir, tmpDir, evidenceDir, serviceEvidenceDir } = environment;
    for (const dir of [workdir, tmpDir, evidenceDir, serviceEvidenceDir]) await mkdir(dir, { mode: 0o700 });
    return { ...environment, featureDir, port };
  } catch (error) {
    await rm(featureDir, { recursive: true, force: true });
    throw error;
  }
}
