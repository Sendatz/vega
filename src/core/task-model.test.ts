import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyTaskModel, requireTaskModelId } from './task-model.js';

const specified = [
  'claude-sonnet-5-5', 'gpt-6.2-sol', 'gpt-6-luna', 'openai/gpt-5-codex', 'vendor/series-2.1',
  'qwen3:8b', 'o3', 'SWE-2.1', 'vendor-large', 'local-model', 'swe-2-1-high',
  'OpenAI/GPT-6-Luna', 'a/b/model-v1+build_2', 'codex/gpt-6-luna',
];

const ambiguous: unknown[] = [
  null, {}, [], 0, 42, true, { id: 'o3' },
  '', ' ', ' o3', 'o3 ', 'gpt 6', 'o3\n', 'o3\u0000', 'modèle-1',
  'model', 'high', '42', '4-5', '2.1',
  '/o3', 'openai/', 'openai//o3', '-o3', 'o3-', 'gpt--6', 'qwen3::8b', '.hidden/o3',
  'auto', 'default', 'unknown', 'latest', 'Vendor/AUTO', 'qwen3:latest', 'gpt-6-latest',
  'gpt-6-latest:high', 'qwen3:default',
  'codex', 'codex-cli', 'claude-code', 'devin', 'github-copilot', 'cursor', 'vendor/Codex-CLI',
  'openai/codex', 'claude_code', 'gemini-cli', 'codex-high',
  'sonnet', 'opus', 'haiku', 'claude-sonnet', 'claude-opus', 'gpt', 'gemini',
  'anthropic/Claude-Sonnet', 'sonnet-high', 'claude-opus:xhigh', 'gpt-low', 'gemini-medium-max',
];

test('classifyTaskModel preserves specific model IDs exactly', () => {
  for (const id of specified) {
    assert.deepEqual(classifyTaskModel(id), { kind: 'specified', id }, id);
    assert.equal(requireTaskModelId(id), id);
  }
});

test('classifyTaskModel marks unusable input ambiguous', () => {
  for (const value of ambiguous) {
    assert.deepEqual(classifyTaskModel(value), { kind: 'ambiguous' }, JSON.stringify(value));
  }
});

test('classifyTaskModel reports only undefined as missing', () => {
  assert.deepEqual(classifyTaskModel(undefined), { kind: 'missing' });
});

test('requireTaskModelId rejects with an actionable message that omits the input', () => {
  const expected = { message: 'Pass --model with a full model ID, not a model family or tool name.' };
  for (const value of [undefined, ...ambiguous]) {
    assert.throws(() => requireTaskModelId(value), expected);
  }
});

test('classifyTaskModel rejects delimited selectors, harness wrappers and unversioned efforts', () => {
  const rejected = [
    'opencode-cli', 'build-cli', 'grok-cli', 'windsurf-cli', 't3-cli', 'opencode', 'build-high', 't3',
    'openai/gpt-5-latest-high', 'default-high', 'qwen3:default-high', 'model-default', 'gpt-6_auto',
    'claude.sonnet.latest', 'model+unknown+v1', 'auto.model-1',
    'swe-high', 'SWE_xhigh', 'grok-high', 'fable-high', 'claude-fable:max',
  ];
  for (const value of rejected) {
    assert.deepEqual(classifyTaskModel(value), { kind: 'ambiguous' }, value);
  }
});

test('classifyTaskModel keeps concrete neighbors of rejected names', () => {
  const kept = [
    'grok-4-high', 'swe-2-high', 'claude-fable-5-2', 'autocomplete-2', 'model-defaults-1',
    'vendor/build-model-2',
  ];
  for (const id of kept) {
    assert.deepEqual(classifyTaskModel(id), { kind: 'specified', id }, id);
  }
});

test('classifyTaskModel ignores fast, effort and cli qualifiers when naming a family', () => {
  const rejected = [
    'sonnet-xhigh-fast', 'claude-sonnet-fast', 'vendor/codex-fast', 'codex-fast-high',
    'SONNET_FAST', 'claude.opus.fast', 'gpt:fast', 'gemini+fast+max', 'codex-cli-fast',
    'codex-fast-cli', 'sonnet-fast-fast', 'opus:high_fast',
    'latest-fast', 'default-high', 'codex-auto', 'gpt-6-latest-fast',
  ];
  for (const value of rejected) {
    assert.deepEqual(classifyTaskModel(value), { kind: 'ambiguous' }, value);
  }
});

test('classifyTaskModel preserves specific model IDs that carry fast or effort', () => {
  const kept = [
    'claude-sonnet-5-5-fast', 'Vendor/Claude-Opus-5-5-xhigh-fast', 'a/b/gpt-6-luna:fast',
    'swe-2-1-fast', 'grok-4_fast_high', 'vendor/codex-mini-fast', 'vendor-large-fast',
  ];
  for (const id of kept) {
    assert.deepEqual(classifyTaskModel(id), { kind: 'specified', id }, id);
    assert.equal(requireTaskModelId(id), id);
  }
});
