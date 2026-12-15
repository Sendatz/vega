import type { PostMergeJobEvidence } from './core/post-merge-watch.js';

export type Gh = (...ghArgs: string[]) => Promise<string>;

interface AllocationInput {
  readonly repository: string;
  readonly mergeCommitSha: string;
  readonly name: string;
  readonly checkRunId: number;
  readonly detailsUrl: string;
}

interface JobLocation {
  readonly runId: number;
  readonly jobId: number;
  readonly attempt: number | undefined;
}

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?(?![\s\S])/;
const REPOSITORY = /^[A-Za-z0-9._-]{1,100}(?![\s\S])/;
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})(?![\s\S])/;
const JOB_MARKER = 'The job was not acquired by Runner of type hosted even after multiple attempts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function positiveId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function decimalId(value: string): number | undefined {
  if (!/^[1-9][0-9]*(?![\s\S])/.test(value)) return undefined;
  const parsed = Number(value);
  return positiveId(parsed) ? parsed : undefined;
}

function validRepository(value: string): boolean {
  const parts = value.split('/');
  return parts.length === 2 && parts[0] !== undefined && OWNER.test(parts[0]) && parts[1] !== undefined &&
    REPOSITORY.test(parts[1]) && parts[1] !== '.' && parts[1] !== '..';
}

function hasControl(value: string): boolean {
  return /[\u0000-\u001f\u007f-\u009f]/.test(value);
}

function parseJobLocation(detailsUrl: string, repository: string): JobLocation | undefined {
  const match = /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/actions\/runs\/([0-9]+)(?:\/attempts\/([0-9]+))?\/job\/([0-9]+)(?![\s\S])/.exec(detailsUrl);
  const owner = match?.[1];
  const repo = match?.[2];
  const run = match?.[3];
  const attemptSegment = match?.[4];
  const job = match?.[5];
  if (owner === undefined || repo === undefined || run === undefined || job === undefined) return undefined;
  const urlRepository = `${owner}/${repo}`;
  if (!validRepository(urlRepository) || urlRepository.toLowerCase() !== repository.toLowerCase()) return undefined;
  const runId = decimalId(run);
  const jobId = decimalId(job);
  const attempt = attemptSegment === undefined ? undefined : decimalId(attemptSegment);
  if (runId === undefined || jobId === undefined || (attemptSegment !== undefined && attempt === undefined)) return undefined;
  return { runId, jobId, attempt };
}

function validInput(input: AllocationInput): boolean {
  return validRepository(input.repository) && !hasControl(input.repository) &&
    input.name.trim() !== '' && !hasControl(input.name) &&
    SHA.test(input.mergeCommitSha) && !/^0+(?![\s\S])/.test(input.mergeCommitSha) &&
    positiveId(input.checkRunId) && !hasControl(input.detailsUrl);
}

function checkRunUrlMatches(value: unknown, repository: string, checkRunId: number): boolean {
  if (typeof value !== 'string') return false;
  const match = /^https:\/\/api\.github\.com\/repos\/([^/?#]+\/[^/?#]+)\/check-runs\/([1-9][0-9]*)(?![\s\S])/.exec(value);
  const actualRepository = match?.[1];
  const actualId = match?.[2];
  return actualRepository !== undefined && actualId !== undefined &&
    validRepository(actualRepository) &&
    actualRepository.toLowerCase() === repository.toLowerCase() && decimalId(actualId) === checkRunId;
}

function validAnnotation(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && typeof value.path === 'string' && typeof value.annotation_level === 'string' &&
    typeof value.message === 'string';
}

function isAllocationNotice(stdout: string): boolean | undefined {
  try {
    const pages: unknown = JSON.parse(stdout);
    if (!Array.isArray(pages) || pages.length === 0 || pages.some((page) => !Array.isArray(page))) return undefined;
    let found = false;
    for (const page of pages) {
      for (const entry of page) {
        if (!validAnnotation(entry)) return undefined;
        if (entry.path === '.github' && entry.annotation_level === 'failure' && entry.message === JOB_MARKER) found = true;
      }
    }
    return found;
  } catch {
    return undefined;
  }
}

export async function readAllocationEvidence(
  gh: Gh,
  input: AllocationInput,
): Promise<PostMergeJobEvidence | undefined> {
  if (!validInput(input)) return undefined;
  const location = parseJobLocation(input.detailsUrl, input.repository);
  if (location === undefined) return undefined;
  let job: unknown;
  try {
    job = JSON.parse(await gh('api', `repos/${input.repository}/actions/jobs/${location.jobId}`));
  } catch {
    return undefined;
  }
  if (!isRecord(job) || job.id !== location.jobId || job.run_id !== location.runId || !positiveId(job.run_attempt) ||
    (location.attempt !== undefined && location.attempt !== job.run_attempt) || job.name !== input.name ||
    job.head_sha !== input.mergeCommitSha || job.status !== 'completed' || job.conclusion !== 'cancelled' ||
    !checkRunUrlMatches(job.check_run_url, input.repository, input.checkRunId) || !Array.isArray(job.steps)) return undefined;

  let allocationNotice: boolean | null;
  if (job.steps.length !== 0) {
    allocationNotice = false;
  } else if ((job.runner_id === 0 || job.runner_id === null) && (job.runner_name === '' || job.runner_name === null)) {
    let annotations: string;
    try {
      annotations = await gh(
        'api', '--paginate', '--slurp',
        `repos/${input.repository}/check-runs/${input.checkRunId}/annotations?per_page=100`,
      );
    } catch {
      allocationNotice = null;
      return {
        name: input.name, attempt: job.run_attempt, status: 'completed', conclusion: 'cancelled',
        stepCount: 0, allocationNotice,
      };
    }
    allocationNotice = isAllocationNotice(annotations) ?? null;
  } else if (positiveId(job.runner_id) || (typeof job.runner_name === 'string' && job.runner_name !== '')) {
    allocationNotice = false;
  } else {
    allocationNotice = null;
  }

  return {
    name: input.name, attempt: job.run_attempt, status: 'completed', conclusion: 'cancelled',
    stepCount: job.steps.length, allocationNotice,
  };
}
