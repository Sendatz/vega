const { once } = require("node:events");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { chromium, webkit } = require("playwright-core");

const MIN = 60_000;
const HOUR = 60 * MIN;

async function startDashboard(t, { now = Date.now(), ai, engine = "chromium", models = ["gpt-5", "claude-5"] } = {}) {
  const { overview } = await import("./metrics.mjs");
  const { statusSeries } = await import("./status.mjs");
  const { dashboard } = await import("./server.mjs");
  const iso = (offset) => new Date(now + offset).toISOString();
  const items = [];
  const prs = [];
  const runs = [];
  const samples = [];
  for (let i = 1; i <= 24; i++) {
    const created = -(i * 55 + 40) * MIN;
    const merged = created + (30 + (i % 7) * 25) * MIN;
    const model = models[i % 2];
    const failed = i % 5 === 0;
    items.push({
      id: "task-" + i,
      title: (i % 3 ? "Improve widget " : "Fix pipeline ") + i,
      titleJa: i % 4 === 0 ? "ウィジェット改善 " + i : undefined,
      contract: "First sentence of task " + i + ". Second sentence adds detail. Third sentence is omitted from the row excerpt.",
      descriptionJa: i % 4 === 0 ? "タスク " + i + " の説明です。二文目です。三文目は省略されます。" : undefined,
      stage: "merged",
      kind: i % 3 ? "change" : "bug",
      model,
      ownerId: i % 2 ? "alice" : "bob",
      createdAt: iso(created),
      updatedAt: iso(merged),
      pr: i,
      failedVerdicts: failed ? 1 : 0,
      landing: { prNumber: i, mergedAt: iso(merged), mergeCommitSha: "sha-" + i },
      history: [
        { at: iso(created + 5 * MIN), from: "created", to: "in-progress", cause: "observed" },
        { at: iso(created + 20 * MIN), from: "in-progress", to: "checks-passed", cause: "gate" },
        { at: iso(merged - 10 * MIN), from: "checks-passed", to: "review-passed", cause: "verdict" },
        { at: iso(merged), from: "review-passed", to: "merged", cause: "land" },
      ],
    });
    prs.push({ number: i, title: "PR " + i, createdAt: iso(created + 15 * MIN), mergedAt: iso(merged), mergeCommit: { oid: "sha-" + i } });
    runs.push({ workflowName: "CI", headSha: "sha-" + i, conclusion: i % 6 === 0 ? "failure" : "success", status: "completed", createdAt: iso(merged), updatedAt: iso(merged + MIN) });
    samples.push({ runId: "task-" + i, jobId: "job-" + i, attempt: 1, passed: !failed, timestamp: iso(merged - 15 * MIN), model });
  }
  const open = [
    ["task-101", "in-progress", 30 * MIN, "alice"],
    ["task-102", "in-progress", 8 * HOUR, "bob"],
    ["task-103", "checks-passed", 30 * HOUR, "alice"],
    ["task-104", "review-passed", 3 * HOUR, "bob"],
    ["task-105", "created", 20 * MIN, "alice"],
  ];
  for (const [id, stage, age, owner] of open) {
    items.push({
      id,
      title: "Open work " + id,
      contract: "Open task body for " + id + ". It is still in flight.",
      stage,
      kind: "change",
      model: "gpt-5",
      ownerId: owner,
      createdAt: iso(-age - 10 * MIN),
      updatedAt: iso(-age),
      history: [{ at: iso(-age), from: "created", to: stage, cause: "observed" }],
      ...(id === "task-101" ? { activeRun: { kind: "build", startedAt: iso(-5 * MIN) } } : {}),
      ...(id === "task-103" ? { pr: 12345 } : {}),
    });
  }
  items.push({
    id: "task-106",
    title: "Stopped work",
    contract: "Stopped task body.",
    stage: "stopped",
    kind: "bug",
    model: "claude-5",
    ownerId: "bob",
    createdAt: iso(-5 * HOUR),
    updatedAt: iso(-4 * HOUR),
    stop: { reason: "retry-limit-reached", at: iso(-4 * HOUR) },
    history: [{ at: iso(-4 * HOUR), from: "in-progress", to: "stopped", cause: "verdict" }],
  });

  const build = (range) =>
    overview({
      repo: "fixture/repo",
      now: range.to,
      observedAt: now,
      range,
      days: (range.to - range.from) / 86_400_000,
      items,
      samples,
      prs,
      runs,
      pullRequests: [],
    });
  const collect = async (days, range) => {
    const data = build(range ?? { from: now - 86_400_000, to: now });
    return { ...data, statusSeries: statusSeries(items, data.series), health: undefined, source: "local", syncedAt: null };
  };
  collect.v2 = async (range) => {
    const data = build(range);
    return {
      stamp: "fixture",
      repo: "fixture/repo",
      syncedAt: null,
      warnings: [],
      load: async () => ({
        rows: data.explore.rows,
        records: items,
        samples,
        prs,
        runs,
        attempts: data.explore.attempts,
        now,
        verdicts: async () => [],
        economics: { executions: [], interventions: [], regressions: [], availability: { samples: true, executions: false, interventions: false, regressions: false } },
        evolution: {
          interventions: [], regressions: [], backtests: [], structuralFixes: [], gitCorrections: [],
          availability: {
            tasks: true, reviews: true, interventions: false, regressions: false, backtests: false,
            structuralFixes: false, githubRuns: true,
          },
        },
      }),
    };
  };
  const config = {
    provider: "apple",
    model: "apple-intelligence",
    summary: "off",
    translation: "off",
    hasKey: false,
    askProvider: "off",
    askModel: "",
    effort: "default",
    askEffort: "default",
    titleTranslation: {
      mode: "off",
      list: { provider: "ollama", model: "qwen3:8b", effort: "default" },
      detail: { provider: "ollama", model: "qwen3:8b", effort: "default" },
    },
    keyStatus: { openai: false, claude: false, gemini: false },
  };
  const writes = [];
  let current = { ...config };
  collect.ai = ai ?? {
    settings: async () => current,
    save: async (input) => {
      writes.push(input);
      const { keyChanges, ...rest } = input;
      current = { ...current, ...rest, keyStatus: { ...current.keyStatus, ...Object.fromEntries(Object.entries(keyChanges ?? {}).map(([k, v]) => [k, v !== null])) } };
      return current;
    },
    generate: async () => ({ text: "generated" }),
  };
  const { createRepoSettings } = await import("./repo-settings.mjs");
  const { createConversations } = await import("./conversations.mjs");
  const settingsRoot = await mkdtemp(join(tmpdir(), "svega-dashboard-"));
  t.after(() => rm(settingsRoot, { recursive: true, force: true }));
  collect.repoSettings = createRepoSettings({ root: settingsRoot });
  collect.proposals = (await import("./proposals.mjs")).createProposals({ root: settingsRoot });
  collect.conversations = createConversations({ root: settingsRoot });
  const server = dashboard(collect);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const browser = engine === "webkit" ? await webkit.launch() : await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const base = "http://127.0.0.1:" + server.address().port + "/";
  return { base, browser, writes, items, prs, runs, now, server, errors: [] };
}

async function open(fixture, hash, options = {}) {
  const page = await fixture.browser.newPage({ viewport: { width: 1440, height: 900 }, ...options });
  page.setDefaultTimeout(8000);
  page.on("console", (message) => {
    if (message.type() === "error") fixture.errors.push(hash + ": " + message.text());
  });
  page.on("pageerror", (error) => fixture.errors.push(hash + ": " + error.message));
  await page.goto(fixture.base + "?refresh=0" + (hash ?? ""));
  return page;
}

module.exports = { startDashboard, open, MIN, HOUR };
