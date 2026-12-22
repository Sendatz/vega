import { appendFileSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  approvalArtifactName,
  approvalSchema,
  approvalVariable,
  approvalWorkflowPath,
  executableConfigDigest,
  executableInputNames,
  isCommitSha,
  isSha256,
  sha256Text,
} from './ci-approval-contract.mjs';

const maximumInputBytes = 1024 * 1024;

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!['--event-path', '--out', '--github-output'].includes(arg)) throw new Error(`Unknown argument: ${arg}`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('-')) throw new Error(`${arg} requires a value`);
    options[arg.slice(2)] = value;
    index += 1;
  }
  for (const required of ['event-path', 'out']) {
    if (options[required] === undefined) throw new Error(`--${required} is required`);
  }
  return options;
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requiredString(value, label) {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${label} is missing`);
  return value;
}

function optionalString(value) {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function requiredSha(value, label) {
  if (!isCommitSha(value)) throw new Error(`${label} must be a lowercase 40-character commit SHA`);
  return value;
}

function requiredPositiveInteger(value, label) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new Error(`${label} must be a positive integer`);
  return value;
}

function parseRepository(value, label) {
  const fullName = requiredString(value, label);
  const parts = fullName.split('/');
  if (parts.length !== 2 || parts.some((part) => !/^[A-Za-z0-9_.-]+$/.test(part))) {
    throw new Error(`${label} must be owner/repo`);
  }
  return { fullName, owner: parts[0], repo: parts[1] };
}

function parseEvent(path) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`GitHub event payload cannot be read: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(parsed) || !isRecord(parsed.pull_request)) throw new Error('GitHub event payload is not a pull_request_target payload');
  if (!isRecord(parsed.repository)) throw new Error('GitHub event payload has no repository object');
  const pullRequest = parsed.pull_request;
  if (!isRecord(pullRequest.base) || !isRecord(pullRequest.head)) throw new Error('GitHub pull request payload has no base/head objects');
  const head = pullRequest.head;
  const base = pullRequest.base;
  const headRepo = isRecord(head.repo) ? head.repo : {};
  return {
    number: requiredPositiveInteger(pullRequest.number ?? parsed.number, 'pull request number'),
    baseRef: requiredString(base.ref, 'pull request base ref'),
    baseSha: requiredSha(base.sha, 'pull request base SHA'),
    headRef: requiredString(head.ref, 'pull request head ref'),
    headSha: requiredSha(head.sha, 'pull request head SHA'),
    headRepository: {
      fullName: requiredString(headRepo.full_name, 'pull request head repository'),
      ...(typeof headRepo.id === 'number' ? { id: headRepo.id } : {}),
      fork: headRepo.fork === true,
    },
    repository: {
      fullName: requiredString(parsed.repository.full_name, 'event repository full name'),
      ...(typeof parsed.repository.id === 'number' ? { id: parsed.repository.id } : {}),
    },
  };
}

function apiBaseUrl(value) {
  return (value ?? 'https://api.github.com').replace(/\/+$/, '');
}

async function fetchJson(url, token, fetchImpl) {
  const headers = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
  };
  if (token !== undefined && token.trim() !== '') headers.authorization = `Bearer ${token}`;
  const response = fetchImpl !== undefined
    ? await fetchImpl(url, { headers })
    : await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 1000);
    const error = new Error(`GitHub API request failed with HTTP ${response.status}: ${detail}`);
    error.status = response.status;
    throw error;
  }
  return response.json();
}

async function readMergeRef({ apiUrl, token, owner, repo, number, fetchImpl }) {
  const url = `${apiUrl}/repos/${owner}/${repo}/git/matching-refs/pull/${number}/merge`;
  const value = await fetchJson(url, token, fetchImpl);
  const entries = Array.isArray(value) ? value : isRecord(value) ? [value] : [];
  const match = entries.find((entry) => isRecord(entry) && entry.ref === `refs/pull/${number}/merge`);
  if (!isRecord(match) || !isRecord(match.object) || match.object.type !== 'commit' || !isCommitSha(match.object.sha)) {
    return undefined;
  }
  return match.object.sha;
}

async function readCommit({ apiUrl, token, owner, repo, mergeSha, fetchImpl }) {
  const value = await fetchJson(`${apiUrl}/repos/${owner}/${repo}/commits/${mergeSha}`, token, fetchImpl);
  if (!isRecord(value) || value.sha !== mergeSha || !Array.isArray(value.parents)) return { mergeSha, parents: [] };
  return {
    mergeSha,
    parents: value.parents.map((parent) => isRecord(parent) && isCommitSha(parent.sha) ? parent.sha : '0'.repeat(40)),
  };
}

function encodedContentPath(path) {
  return path.split('/').map(encodeURIComponent).join('/');
}

async function readContentInput({ apiUrl, token, owner, repo, mergeSha, path, fetchImpl }) {
  const url = `${apiUrl}/repos/${owner}/${repo}/contents/${encodedContentPath(path)}?ref=${mergeSha}`;
  let value;
  try {
    value = await fetchJson(url, token, fetchImpl);
  } catch (error) {
    if (error instanceof Error && 'status' in error && error.status === 404) return { path, state: 'absent' };
    throw error;
  }
  if (!isRecord(value) || value.type !== 'file' || typeof value.content !== 'string') return { path, state: 'unsupported' };
  if (typeof value.size === 'number' && value.size > maximumInputBytes) return { path, state: 'unsupported' };
  const content = Buffer.from(value.content, 'base64').toString('utf8');
  if (Buffer.byteLength(content, 'utf8') > maximumInputBytes) return { path, state: 'unsupported' };
  return { path, state: 'file', content, sha256: sha256Text(content) };
}

function authorizationDecision({ executable, authorization, revisionBinding }) {
  if (!revisionBinding.ok) return { decision: 'denied', reason: revisionBinding.reason };
  if (executable.unsupported.length > 0) return { decision: 'denied', reason: 'unsupported-input' };
  if (!executable.hasExecutableConfig) return { decision: 'not-required', reason: 'no-executable-config' };
  if (authorization === undefined) return { decision: 'denied', reason: 'missing-authorization' };
  if (!isSha256(authorization)) return { decision: 'denied', reason: 'invalid-authorization' };
  if (authorization !== executable.configHash) return { decision: 'denied', reason: 'digest-mismatch' };
  return { decision: 'approved', reason: 'digest-match' };
}

function writeGitHubOutput(path, values) {
  if (path === undefined) return;
  appendFileSync(path, Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join(''));
}

async function main(argv = process.argv.slice(2), env = process.env, writeOut = (s) => process.stdout.write(s), fetchImpl = undefined) {
  const args = parseArgs(argv);
  if (env.GITHUB_EVENT_NAME !== 'pull_request_target') throw new Error('ci-approval-producer must run only on pull_request_target');
  const workflowRef = requiredString(env.GITHUB_WORKFLOW_REF, 'GITHUB_WORKFLOW_REF');
  if (!workflowRef.includes(`/${approvalWorkflowPath}@`)) throw new Error(`ci-approval-producer must run from ${approvalWorkflowPath}`);
  const event = parseEvent(args['event-path']);
  const repository = parseRepository(env.GITHUB_REPOSITORY, 'GITHUB_REPOSITORY');
  if (repository.fullName !== event.repository.fullName) throw new Error('GITHUB_REPOSITORY does not match the event repository');
  const runId = requiredString(env.GITHUB_RUN_ID, 'GITHUB_RUN_ID');
  const runAttempt = requiredString(env.GITHUB_RUN_ATTEMPT, 'GITHUB_RUN_ATTEMPT');
  const apiUrl = apiBaseUrl(env.GITHUB_API_URL);
  const token = env.GITHUB_TOKEN ?? env.GH_TOKEN;
  const [owner, repo] = [repository.owner, repository.repo];

  const mergeSha = await readMergeRef({ apiUrl, token, owner, repo, number: event.number, fetchImpl });
  let revisionBinding = { ok: false, reason: 'merge-ref-missing' };
  let merge;
  let executable = {
    configHash: null,
    hasExecutableConfig: false,
    inputs: [],
    unsupported: [],
  };
  if (mergeSha !== undefined) {
    merge = await readCommit({ apiUrl, token, owner, repo, mergeSha, fetchImpl });
    const [testedBaseSha, testedHeadSha] = merge.parents;
    revisionBinding = merge.parents.length === 2 && testedHeadSha === event.headSha
      ? { ok: true, testedBaseSha, testedHeadSha }
      : { ok: false, reason: 'revision-binding-mismatch', testedBaseSha, testedHeadSha };
    const readInputs = await Promise.all(executableInputNames.map((path) => readContentInput({
      apiUrl, token, owner, repo, mergeSha, path, fetchImpl,
    })));
    const files = readInputs.filter((input) => input.state === 'file');
    const overlay = files.find((input) => input.path === '.svega.json');
    const executableInputs = files.filter((input) => input.path !== '.svega.json');
    executable = {
      configHash: executableConfigDigest({
        overlayText: overlay?.content,
        inputs: executableInputs.map((input) => ({ path: input.path, sha256: input.sha256 })),
      }),
      hasExecutableConfig: overlay !== undefined || executableInputs.length > 0,
      inputs: files.map((input) => ({ path: input.path, sha256: input.sha256 })),
      unsupported: readInputs.filter((input) => input.state === 'unsupported').map((input) => input.path),
    };
  }

  const authorizationInput = env[approvalVariable]?.trim();
  const hasAuthorization = authorizationInput !== undefined && authorizationInput !== '';
  const outcome = authorizationDecision({
    executable,
    authorization: hasAuthorization ? authorizationInput : undefined,
    revisionBinding,
  });
  const artifactName = approvalArtifactName({
    pullRequestNumber: event.number,
    headSha: event.headSha,
    runId,
    runAttempt,
  });
  const record = {
    schema: approvalSchema,
    repository: event.repository,
    pullRequest: {
      number: event.number,
      base: {
        ref: event.baseRef,
        sha: event.baseSha,
        ...(revisionBinding.testedBaseSha !== undefined ? { testedSha: revisionBinding.testedBaseSha } : {}),
      },
      head: {
        ref: event.headRef,
        sha: event.headSha,
        repository: event.headRepository,
      },
      ...(mergeSha !== undefined ? { mergeSha } : {}),
    },
    executableConfig: executable,
    authorization: {
      variable: approvalVariable,
      present: hasAuthorization,
      ...(isSha256(authorizationInput) ? { digest: authorizationInput } : {}),
    },
    decision: outcome.decision,
    reason: outcome.reason,
    producer: {
      trustedActor: 'github-actions-workflow-run',
      evidenceChannel: 'github-actions-workflow-run-artifact',
      eventName: 'pull_request_target',
      workflowPath: approvalWorkflowPath,
      workflowRef,
      ...(optionalString(env.GITHUB_WORKFLOW_SHA) !== undefined ? { workflowSha: env.GITHUB_WORKFLOW_SHA } : {}),
      runId,
      runAttempt,
      job: requiredString(env.GITHUB_JOB, 'GITHUB_JOB'),
      serverUrl: (env.GITHUB_SERVER_URL ?? 'https://github.com').replace(/\/+$/, ''),
      artifactName,
    },
    createdAt: new Date().toISOString(),
  };
  writeFileSync(args.out, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  writeGitHubOutput(args['github-output'], {
    'artifact-name': artifactName,
    decision: outcome.decision,
    reason: outcome.reason,
    ...(executable.configHash !== null ? { digest: executable.configHash } : {}),
    ...(mergeSha !== undefined ? { 'merge-sha': mergeSha } : {}),
  });
  writeOut(`ci-approval-producer decision=${outcome.decision} reason=${outcome.reason} artifact=${artifactName}\n`);
}

export async function runCiApprovalProducer({ argv, env, fetchImpl }) {
  let stdout = '';
  let stderr = '';
  try {
    await main(argv, env, (s) => { stdout += s; }, fetchImpl);
    return { status: 0, stdout, stderr };
  } catch (error) {
    stderr += `ci-approval-producer fail: ${error instanceof Error ? error.message : String(error)}\n`;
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
    process.stderr.write(`ci-approval-producer fail: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
