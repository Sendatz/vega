import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { executableConfigDigest, executableInputNames, isSha256, sha256Text } from './ci-approval-contract.mjs';

export const approvalVariable = 'SVEGA_APPROVED_CONFIG_SHA256';
const maximumInputBytes = 1024 * 1024;

export function parseRootOption(argv) {
  let root = process.cwd();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg !== '--root') throw new Error(`Unknown argument: ${arg}`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('-')) throw new Error('--root requires a value');
    root = value;
    index += 1;
  }
  return root;
}

export function executableConfigInputs(root) {
  const canonicalRoot = realpathSync(root);
  const files = [];
  for (const path of executableInputNames) {
    const fullPath = join(canonicalRoot, path);
    const stat = lstatSync(fullPath, { throwIfNoEntry: false });
    if (stat === undefined) continue;
    if (!stat.isFile()) {
      throw new Error(`Executable configuration input ${path} must be a regular file inside the evaluated checkout; symlinks and special files are not safe digest inputs.`);
    }
    const content = readFileSync(fullPath, 'utf8');
    if (Buffer.byteLength(content, 'utf8') > maximumInputBytes) {
      throw new Error(`Executable configuration input ${path} exceeds the one-megabyte digest input limit.`);
    }
    files.push({ path, content, sha256: sha256Text(content) });
  }
  const overlay = files.find((input) => input.path === '.svega.json');
  const executableInputs = files.filter((input) => input.path !== '.svega.json');
  const configHash = executableConfigDigest({
    overlayText: overlay?.content,
    inputs: executableInputs.map((input) => ({ path: input.path, sha256: input.sha256 })),
  });
  return {
    root: canonicalRoot,
    configHash,
    trustConfigHash: configHash,
    hasExecutableConfig: overlay !== undefined || executableInputs.length > 0,
    inputs: files.map((input) => ({ path: input.path, sha256: input.sha256 })),
    unsupported: [],
  };
}

export function evaluateIndependentApproval(root, approvalInput) {
  const inputs = executableConfigInputs(root);
  if (!inputs.hasExecutableConfig) return { ...inputs, decision: 'not-needed' };
  const approvedDigest = approvalInput?.trim();
  if (approvedDigest === undefined || approvedDigest === '') return { ...inputs, decision: 'missing' };
  if (!isSha256(approvedDigest)) return { ...inputs, decision: 'invalid', approvedDigest };
  if (approvedDigest !== inputs.configHash) return { ...inputs, decision: 'mismatch', approvedDigest };
  return { ...inputs, decision: 'approved', approvedDigest };
}

export function independentApprovalError(result) {
  if (result.decision === 'missing') {
    return `Executable configuration requires independent approval. A maintainer must review the executable inputs, verify digest ${result.configHash} with scripts/ci-config-digest.mjs, and set repository variable ${approvalVariable}; refusing to run repository-defined commands in CI.`;
  }
  if (result.decision === 'invalid') {
    return `Independent approval in ${approvalVariable} is not a lowercase SHA-256 digest; refusing to run repository-defined commands in CI.`;
  }
  if (result.decision === 'mismatch') {
    return `Executable configuration digest ${result.configHash} does not match independently approved digest ${result.approvedDigest}; refusing to run repository-defined commands in CI.`;
  }
  throw new Error(`No independent approval error for decision ${result.decision}`);
}
