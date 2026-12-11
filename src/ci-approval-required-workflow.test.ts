import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('..', import.meta.url));

test('reusable approval workflow is additive, least-privilege, and uses the resolved workflow commit for enforcement code', () => {
  const workflow = readFileSync(join(project, '.github', 'workflows', 'ci-approval-required.yml'), 'utf8');
  assert.match(workflow, /workflow_call:/);
  assert.match(workflow, /^permissions:\n  contents: read\n/m);
  assert.match(workflow, /actions: read/);
  assert.match(workflow, /contents: read/);
  assert.match(workflow, /TRUSTED_WORKFLOW_REPOSITORY: \$\{\{ job\.workflow_repository \}\}/);
  assert.match(workflow, /TRUSTED_WORKFLOW_FILE_PATH: \$\{\{ job\.workflow_file_path \}\}/);
  assert.match(workflow, /TRUSTED_WORKFLOW_SHA: \$\{\{ job\.workflow_sha \}\}/);
  assert.match(workflow, /Sendatz\/vega/);
  assert.match(workflow, /\.github\/workflows\/ci-approval-required\.yml/);

  const enforcement = workflow.slice(workflow.indexOf('Check out trusted enforcement'), workflow.indexOf('uses: actions/setup-node'));
  assert.match(enforcement, /uses: actions\/checkout@v4/);
  assert.match(enforcement, /repository: \$\{\{ job\.workflow_repository \}\}/);
  assert.match(enforcement, /ref: \$\{\{ job\.workflow_sha \}\}/);
  assert.match(enforcement, /path: enforcement/);
  assert.match(enforcement, /persist-credentials: false/);
  assert.doesNotMatch(enforcement, /ref: main|refs\/pull|github\.sha/);

  assert.match(workflow, /Check out tested pull request merge as data[\s\S]*?path: candidate[\s\S]*?ref: \$\{\{ github\.sha \}\}[\s\S]*?persist-credentials: false/);
  assert.match(workflow, /Check out tested push revision as data[\s\S]*?path: candidate[\s\S]*?ref: \$\{\{ github\.sha \}\}[\s\S]*?persist-credentials: false/);
  assert.match(workflow, /node enforcement\/scripts\/ci-approval-consumer\.mjs[\s\S]*?--root candidate/);
  assert.match(workflow, /node enforcement\/scripts\/ci-approval-gate\.mjs --root candidate/);
  assert.match(workflow, /PULL_REQUEST_NUMBER_INPUT: \$\{\{ github\.event\.pull_request\.number \|\| '' \}\}/);
  assert.match(workflow, /HEAD_SHA_INPUT: \$\{\{ github\.event\.pull_request\.head\.sha \|\| github\.sha \}\}/);
  assert.match(workflow, /TESTED_SHA_INPUT: \$\{\{ github\.sha \}\}/);
  assert.doesNotMatch(workflow, /inputs:|trusted_ref|statuses:|checks:|id-token:|secrets\./);
  assert.doesNotMatch(workflow, /working-directory:\s*candidate/);
  assert.doesNotMatch(workflow, /node\s+candidate\//);
  assert.doesNotMatch(workflow, /npm[^\n]*(?:--prefix\s+candidate|cd\s+candidate)/);

  const ci = readFileSync(join(project, '.github', 'workflows', 'ci.yml'), 'utf8');
  const release = readFileSync(join(project, '.github', 'workflows', 'release.yml'), 'utf8');
  assert.doesNotMatch(ci, /ci-approval-required|needs:\s*approval/);
  assert.doesNotMatch(release, /ci-approval-required|needs:\s*approval/);
  assert.match(ci, /os: \[ubuntu-latest, macos-latest\]/);

  const docs = readFileSync(join(project, 'docs', 'ci-approval-producer.md'), 'utf8');
  assert.match(docs, /ci-approval-required\.yml@<trusted-workflow-commit>/);
  assert.match(docs, /job\.workflow_sha/);
  assert.match(docs, /squash commit/);
  assert.match(docs, /Do not use `main`, a moving tag/);
});

