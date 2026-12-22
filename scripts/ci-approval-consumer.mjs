import { appendFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import {
  approvalArtifactName,
  approvalSchema,
  approvalVariable,
  approvalWorkflowPath,
  executableConfigDigest,
  apiBaseUrl,
  isCommitSha,
  isSha256,
  repositoryParts,
  requireSha,
} from './ci-approval-contract.mjs';
import { executableConfigInputs } from './ci-executable-config.mjs';

const maximumArtifactBytes = 5 * 1024 * 1024;

class PendingEvidence extends Error {}
class RejectedEvidence extends Error {}
class InapplicableEvidence extends Error {}

function remainingMilliseconds(deadline, label, nowImpl = Date.now) {
  const remaining = deadline - nowImpl();
  if (remaining <= 0) throw new PendingEvidence(`${label} reached the bounded waiting cutoff`);
  return remaining;
}

function parseArgs(argv) {
  const options = { once: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--once') {
      options.once = true;
      continue;
    }
    if (!['--pr-number', '--head-sha', '--merge-sha', '--root', '--output', '--timeout-ms', '--interval-ms'].includes(arg)) {
      throw new Error(`Unknown argument: ${arg}`);
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('-')) throw new Error(`${arg} requires a value`);
    options[arg.slice(2)] = value;
    index += 1;
  }
  for (const required of ['pr-number', 'head-sha', 'merge-sha', 'root']) {
    if (options[required] === undefined) throw new Error(`--${required} is required`);
  }
  return options;
}

function integer(value, label, fallback) {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value)) throw new Error(`${label} must be a positive integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`${label} must be a positive integer`);
  return parsed;
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireRecord(value, label) {
  if (!isRecord(value)) throw new RejectedEvidence(`approval artifact ${label} is not an object`);
  return value;
}

async function fetchResponse(url, deadline, context) {
  const headers = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
  };
  if (context.token !== undefined && context.token.trim() !== '') headers.authorization = `Bearer ${context.token}`;
  const budget = remainingMilliseconds(deadline, 'GitHub API request', context.now);
  let response;
  try {
    if (context.fetchImpl !== undefined) {
      const signal = context.timeoutSignalImpl !== undefined ? context.timeoutSignalImpl(budget) : undefined;
      response = await context.fetchImpl(url, signal !== undefined ? { headers, signal } : { headers });
    } else {
      const signal = (context.timeoutSignalImpl ?? AbortSignal.timeout)(budget);
      response = await fetch(url, { headers, signal });
    }
  } catch (error) {
    throw new PendingEvidence(`GitHub API request did not complete: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 500);
    if (response.status === 401 || response.status === 403) {
      throw new RejectedEvidence(`GitHub API permission check failed with HTTP ${response.status}: ${detail}`);
    }
    throw new PendingEvidence(`GitHub API request returned HTTP ${response.status}: ${detail}`);
  }
  return response;
}

async function fetchJson(url, deadline, context) {
  const response = await fetchResponse(url, deadline, context);
  try {
    return await response.json();
  } catch (error) {
    throw new PendingEvidence(`GitHub API returned malformed JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function fetchArchive(url, deadline, context) {
  const response = await fetchResponse(url, deadline, context);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > maximumArtifactBytes) throw new RejectedEvidence('approval artifact archive exceeds the size limit');
  return bytes;
}

function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) {
    let value = (crc ^ byte) & 0xff;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? (0xedb88320 ^ (value >>> 1)) >>> 0 : value >>> 1;
    }
    crc = (crc >>> 8) ^ value;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function endOfCentralDirectory(buffer) {
  const minimum = Math.max(0, buffer.length - 22 - 65535);
  for (let offset = buffer.length - 22; offset >= minimum; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) return offset;
  }
  throw new RejectedEvidence('approval artifact is not a readable zip archive');
}

function extractSingleZipFile(buffer) {
  if (buffer.length < 22) throw new RejectedEvidence('approval artifact is not a readable zip archive');
  const endOffset = endOfCentralDirectory(buffer);
  if (buffer.readUInt16LE(endOffset + 4) !== 0 || buffer.readUInt16LE(endOffset + 6) !== 0) {
    throw new RejectedEvidence('approval artifact zip uses an unsupported multi-disk archive');
  }
  const entryCount = buffer.readUInt16LE(endOffset + 10);
  const centralSize = buffer.readUInt32LE(endOffset + 12);
  const centralOffset = buffer.readUInt32LE(endOffset + 16);
  if (centralOffset + centralSize > endOffset) throw new RejectedEvidence('approval artifact zip has a malformed central directory');
  const files = [];
  let offset = centralOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) {
      throw new RejectedEvidence('approval artifact zip has a malformed central directory entry');
    }
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const crc = buffer.readUInt32LE(offset + 16);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const nameStart = offset + 46;
    const nameEnd = nameStart + nameLength;
    if (nameEnd > buffer.length) throw new RejectedEvidence('approval artifact zip has a truncated file name');
    const name = buffer.subarray(nameStart, nameEnd).toString('utf8');
    if (!name.endsWith('/')) files.push({ name, flags, method, crc, compressedSize, uncompressedSize, localOffset });
    offset = nameEnd + extraLength + commentLength;
  }
  if (files.length !== 1) throw new RejectedEvidence(`approval artifact zip must contain exactly one file, found ${files.length}`);
  const file = files[0];
  if (file.uncompressedSize > maximumArtifactBytes) throw new RejectedEvidence('approval artifact zip entry exceeds the size limit');
  if ((file.flags & 1) !== 0) throw new RejectedEvidence('approval artifact zip entry is encrypted');
  if (file.compressedSize > maximumArtifactBytes || file.uncompressedSize > maximumArtifactBytes) {
    throw new RejectedEvidence('approval artifact zip entry exceeds the size limit');
  }
  if (file.localOffset + 30 > buffer.length || buffer.readUInt32LE(file.localOffset) !== 0x04034b50) {
    throw new RejectedEvidence('approval artifact zip has a malformed local file header');
  }
  const localNameLength = buffer.readUInt16LE(file.localOffset + 26);
  const localExtraLength = buffer.readUInt16LE(file.localOffset + 28);
  const dataStart = file.localOffset + 30 + localNameLength + localExtraLength;
  const dataEnd = dataStart + file.compressedSize;
  if (dataEnd > buffer.length) throw new RejectedEvidence('approval artifact zip has truncated file data');
  const compressed = buffer.subarray(dataStart, dataEnd);
  let content;
  if (file.method === 0) content = Buffer.from(compressed);
  else if (file.method === 8) {
    try {
      content = inflateRawSync(compressed, { maxOutputLength: maximumArtifactBytes + 1 });
    } catch (error) {
      throw new RejectedEvidence(`approval artifact zip entry cannot be inflated: ${error instanceof Error ? error.message : String(error)}`);
    }
  } else {
    throw new RejectedEvidence(`approval artifact zip uses unsupported compression method ${file.method}`);
  }
  if (content.length !== file.uncompressedSize || crc32(content) !== file.crc) {
    throw new RejectedEvidence('approval artifact zip entry fails its integrity check');
  }
  return { name: file.name, content };
}

function requiredApiNumber(value, label) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new RejectedEvidence(`workflow run ${label} is not a positive numeric id`);
  }
  return value;
}

function usableRun(run) {
  return isRecord(run)
    && run.event === 'pull_request_target'
    && run.path === approvalWorkflowPath
    && run.status === 'completed'
    && run.conclusion === 'success'
    && typeof run.id === 'number'
    && typeof run.run_attempt === 'number';
}

function artifactPrefix(prNumber, headSha) {
  return `svega-executable-config-approval-pr-${prNumber}-head-${headSha}-run-`;
}

function expectedRunArtifactName(intended, run) {
  return approvalArtifactName({
    pullRequestNumber: intended.prNumber,
    headSha: intended.headSha,
    runId: String(run.id),
    runAttempt: String(run.run_attempt),
  });
}

async function selectRunArtifact(context, intended, run, prefix, deadline) {
  const expectedName = expectedRunArtifactName(intended, run);
  let fallback;
  for (let page = 1; ; page += 1) {
    const url = `${context.apiUrl}/repos/${context.owner}/${context.repo}/actions/runs/${run.id}/artifacts?per_page=100&page=${page}`;
    const value = await fetchJson(url, deadline, context);
    if (!isRecord(value) || !Array.isArray(value.artifacts)) throw new RejectedEvidence('workflow artifact list response was malformed');
    const named = value.artifacts.filter((artifact) => isRecord(artifact) && typeof artifact.name === 'string');
    const exact = named.find((artifact) => artifact.name === expectedName);
    if (exact !== undefined) return exact;
    fallback ??= named.find((artifact) => artifact.name.startsWith(prefix));
    if (value.artifacts.length < 100) return fallback;
    if (context.now() >= deadline) throw new PendingEvidence('workflow artifact pagination reached the bounded waiting cutoff');
  }
}

function nested(value, key, label) {
  return requireRecord(value[key], label);
}

function validExecutableInputs(value) {
  return Array.isArray(value)
    && value.every((input) => isRecord(input)
      && typeof input.path === 'string'
      && input.path.length > 0
      && isSha256(input.sha256));
}

function validUnsupportedInputs(value) {
  return Array.isArray(value) && value.every((input) => typeof input === 'string' && input.length > 0);
}

function sameExecutableInputs(recorded, actual) {
  if (recorded.length !== actual.length) return false;
  const normalize = (inputs) => [...inputs].sort((left, right) => left.path.localeCompare(right.path));
  const expected = normalize(recorded);
  const observed = normalize(actual);
  return expected.every((input, index) => input.path === observed[index]?.path && input.sha256 === observed[index]?.sha256);
}

function validateTestedRevisionInputs(executable, actual) {
  if (typeof executable.hasExecutableConfig !== 'boolean') {
    throw new RejectedEvidence('approval artifact executable-config presence flag is malformed');
  }
  if (executable.configHash !== actual.configHash) {
    throw new RejectedEvidence(`approval artifact executable-config digest ${String(executable.configHash)} does not match the tested merge revision digest ${actual.configHash}`);
  }
  if (executable.hasExecutableConfig !== actual.hasExecutableConfig) {
    throw new RejectedEvidence('approval artifact executable-config presence does not match the tested merge revision');
  }
  if (!sameExecutableInputs(executable.inputs, actual.inputs)) {
    throw new RejectedEvidence('approval artifact executable-config input list does not match the tested merge revision');
  }
}

function validateEvidenceRecord(recordValue, intended, artifact, run, actualInputs) {
  const record = requireRecord(recordValue, 'record');
  if (record.schema !== approvalSchema) throw new RejectedEvidence('approval artifact schema does not match the executable-config approval schema');
  const repository = nested(record, 'repository', 'repository');
  if (repository.fullName !== intended.repository) {
    throw new RejectedEvidence(`approval artifact repository ${String(repository.fullName)} does not match ${intended.repository}`);
  }
  const pullRequest = nested(record, 'pullRequest', 'pull request');
  if (pullRequest.number !== intended.prNumber) {
    throw new RejectedEvidence(`approval artifact pull request number ${String(pullRequest.number)} does not match ${intended.prNumber}`);
  }
  const head = nested(pullRequest, 'head', 'pull request head');
  if (head.sha !== intended.headSha) throw new RejectedEvidence('approval artifact head SHA does not match the intended head revision');
  const executable = nested(record, 'executableConfig', 'executable config');
  const authorization = nested(record, 'authorization', 'authorization');
  const producer = nested(record, 'producer', 'producer');
  if (producer.trustedActor !== 'github-actions-workflow-run' || producer.evidenceChannel !== 'github-actions-workflow-run-artifact') {
    throw new RejectedEvidence('approval artifact does not identify the trusted workflow-run evidence channel');
  }
  if (producer.workflowPath !== approvalWorkflowPath) {
    throw new RejectedEvidence(`approval artifact producer workflow path ${String(producer.workflowPath)} is not ${approvalWorkflowPath}`);
  }
  if (producer.eventName !== 'pull_request_target') throw new RejectedEvidence('approval artifact producer event is not pull_request_target');
  if (typeof producer.workflowRef !== 'string' || !producer.workflowRef.includes(`/${approvalWorkflowPath}@`)) {
    throw new RejectedEvidence('approval artifact workflow ref does not identify the approval workflow');
  }
  if (producer.runId !== String(run.id)) throw new RejectedEvidence('approval artifact producer run id does not match the containing workflow run id');
  if (producer.runAttempt !== String(run.run_attempt)) {
    throw new RejectedEvidence('approval artifact producer run attempt does not match the containing workflow run attempt');
  }
  const expectedArtifactName = expectedRunArtifactName(intended, run);
  if (artifact.name !== expectedArtifactName) {
    throw new RejectedEvidence(`approval artifact name ${String(artifact.name)} is not the exact producing-run artifact name ${expectedArtifactName}`);
  }
  if (producer.artifactName !== artifact.name) throw new RejectedEvidence('approval artifact producer artifact name does not match the containing artifact name');
  if (!validExecutableInputs(executable.inputs) || !validUnsupportedInputs(executable.unsupported)) {
    throw new RejectedEvidence('approval artifact executable-config inputs are malformed');
  }
  if (authorization.variable !== approvalVariable) throw new RejectedEvidence('approval artifact authorization variable does not match the executable-config approval variable');
  if (pullRequest.mergeSha === undefined) {
    const base = nested(pullRequest, 'base', 'pull request base');
    const mergeRefMissing = record.decision === 'denied'
      && record.reason === 'merge-ref-missing'
      && base.testedSha === undefined
      && executable.configHash === null
      && executable.hasExecutableConfig === false
      && executable.inputs.length === 0
      && executable.unsupported.length === 0;
    if (!mergeRefMissing) {
      throw new RejectedEvidence('approval artifact has no evaluated merge revision and is not the producer merge-ref-missing outcome');
    }
    throw new InapplicableEvidence('approval artifact evaluated no merge revision and does not speak for the tested merge');
  }
  if (!isCommitSha(pullRequest.mergeSha)) throw new RejectedEvidence('approval artifact merge revision is missing or malformed');
  if (!isSha256(executable.configHash)) throw new RejectedEvidence('approval artifact executable-config digest is missing or malformed');
  if (pullRequest.mergeSha !== intended.mergeSha) {
    throw new InapplicableEvidence(`approval artifact is stale or mismatched: merge revision ${String(pullRequest.mergeSha)} is not the tested merge ${intended.mergeSha}`);
  }
  validateTestedRevisionInputs(executable, actualInputs);
  if (record.decision === 'denied') {
    throw new RejectedEvidence(`independent executable-config approval was denied (${String(record.reason ?? 'no reason recorded')})`);
  }
  if (record.decision === 'approved') {
    if (executable.hasExecutableConfig !== true || executable.inputs.length === 0 || executable.unsupported.length > 0) {
      throw new RejectedEvidence('approved artifact does not record a consistent executable-config input set');
    }
    if (authorization.present !== true || authorization.digest !== executable.configHash) {
      throw new RejectedEvidence('approved artifact does not bind the independent authorization digest to the executable-config digest');
    }
    return { decision: 'approved', digest: executable.configHash };
  }
  if (record.decision === 'not-required') {
    const emptyDigest = executableConfigDigest({ inputs: [] });
    if (executable.hasExecutableConfig !== false || executable.inputs.length > 0 || executable.unsupported.length > 0 || executable.configHash !== emptyDigest) {
      throw new RejectedEvidence('not-required artifact does not record a revision with no executable-config input');
    }
    return { decision: 'not-required', digest: executable.configHash };
  }
  throw new RejectedEvidence(`approval artifact decision ${String(record.decision)} is not positive approval`);
}

async function evaluateArtifact(context, intended, run, artifact, deadline) {
  if (typeof artifact.id !== 'number' || !Number.isSafeInteger(artifact.id) || artifact.id < 1) {
    throw new RejectedEvidence('workflow artifact id is missing or malformed');
  }
  const url = `${context.apiUrl}/repos/${context.owner}/${context.repo}/actions/artifacts/${artifact.id}/zip`;
  const archive = await fetchArchive(url, deadline, context);
  const entry = extractSingleZipFile(archive);
  let parsed;
  try {
    parsed = JSON.parse(entry.content.toString('utf8'));
  } catch (error) {
    throw new RejectedEvidence(`approval artifact JSON cannot be parsed: ${error instanceof Error ? error.message : String(error)}`);
  }
  return validateEvidenceRecord(parsed, intended, artifact, run, intended.actualInputs);
}

async function scanOnce(context, intended, deadline) {
  const prefix = artifactPrefix(intended.prNumber, intended.headSha);
  for (let page = 1; ; page += 1) {
    const workflow = encodeURIComponent('ci-approval.yml');
    const query = `event=pull_request_target&status=completed&per_page=100&page=${page}`;
    const url = `${context.apiUrl}/repos/${context.owner}/${context.repo}/actions/workflows/${workflow}/runs?${query}`;
    const value = await fetchJson(url, deadline, context);
    if (!isRecord(value) || !Array.isArray(value.workflow_runs)) throw new RejectedEvidence('workflow run list response was malformed');
    for (const run of value.workflow_runs) {
      if (!usableRun(run)) continue;
      requiredApiNumber(run.id, 'id');
      requiredApiNumber(run.run_attempt, 'attempt');
      const artifact = await selectRunArtifact(context, intended, run, prefix, deadline);
      if (artifact !== undefined) {
        try {
          return { ...(await evaluateArtifact(context, intended, run, artifact, deadline)), runId: run.id, runAttempt: run.run_attempt, artifactName: artifact.name };
        } catch (error) {
          if (!(error instanceof InapplicableEvidence)) throw error;
        }
      }
    }
    if (value.workflow_runs.length < 100) return undefined;
    if (context.now() >= deadline) throw new PendingEvidence('workflow run pagination reached the bounded waiting cutoff');
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function writeOutput(path, result) {
  if (path === undefined) return;
  appendFileSync(path, `digest=${result.digest}\ndecision=${result.decision}\n`);
}

async function main(
  argv = process.argv.slice(2),
  env = process.env,
  writeOut = (s) => process.stdout.write(s),
  options = {},
) {
  const args = parseArgs(argv);
  const prNumber = integer(args['pr-number'], '--pr-number', 0);
  const headSha = requireSha(args['head-sha'], 'pull request head SHA', 40);
  const mergeSha = requireSha(args['merge-sha'], 'tested merge SHA', 40);
  if (!isCommitSha(headSha) || !isCommitSha(mergeSha)) throw new Error('revision SHAs must use lowercase hexadecimal');
  const timeoutMs = integer(args['timeout-ms'], '--timeout-ms', 600_000);
  const intervalMs = integer(args['interval-ms'], '--interval-ms', 5_000);
  const repository = env.GITHUB_REPOSITORY;
  const [owner, repo] = repositoryParts(repository);
  const now = options.nowImpl ?? Date.now;
  const sleepImpl = options.sleepImpl ?? sleep;
  const context = {
    apiUrl: apiBaseUrl(env.GITHUB_API_URL),
    owner,
    repo,
    token: env.GITHUB_TOKEN ?? env.GH_TOKEN,
    fetchImpl: options.fetchImpl,
    now,
    timeoutSignalImpl: options.timeoutSignalImpl,
  };
  const actualInputs = executableConfigInputs(args.root);
  const intended = { repository, prNumber, headSha, mergeSha, actualInputs };
  const deadline = now() + timeoutMs;
  let lastReason = `no approval artifact for pull request ${prNumber} head ${headSha}`;
  for (;;) {
    let result;
    try {
      result = await scanOnce(context, intended, deadline);
    } catch (error) {
      if (error instanceof RejectedEvidence) throw error;
      lastReason = error instanceof Error ? error.message : String(error);
    }
    if (result !== undefined) {
      writeOutput(args.output, result);
      writeOut(`ci-approval-consumer pass decision=${result.decision} digest=${result.digest} run=${result.runId} attempt=${result.runAttempt} artifact=${result.artifactName} merge=${mergeSha} head=${headSha}\n`);
      return;
    }
    if (args.once || now() + intervalMs >= deadline) break;
    await sleepImpl(intervalMs);
  }
  throw new Error(`independent executable-config approval is absent or still unavailable after bounded waiting: ${lastReason}`);
}

export async function runCiApprovalConsumer({ argv, env, fetchImpl, nowImpl, sleepImpl, timeoutSignalImpl }) {
  let stdout = '';
  let stderr = '';
  try {
    await main(argv, env, (s) => { stdout += s; }, { fetchImpl, nowImpl, sleepImpl, timeoutSignalImpl });
    return { status: 0, stdout, stderr };
  } catch (error) {
    stderr += `ci-approval-consumer fail: ${error instanceof Error ? error.message : String(error)}\n`;
    return { status: 1, stdout, stderr };
  }
}

const invokedDirectly = process.argv[1] !== undefined && (() => {
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  try {
    await main();
  } catch (error) {
    process.stderr.write(`ci-approval-consumer fail: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
