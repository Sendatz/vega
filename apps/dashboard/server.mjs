import { createConversations, isConversationRoute, serveConversations } from "./conversations.mjs";
import { conversationBodyLimit } from "./conversation.mjs";
import { chatContext, chatEnrichment, chatMetrics, chatRange, chatTaskIds, comparesRepos, validChat, withCitations } from "./chat.mjs";
import { taskAskContext, validTaskAsk } from "./task-ask.mjs";
import { createAI, routeForOperation, validReviewTranslation } from "./ai.mjs";
import { statusSeries } from "./status.mjs";
import { createPullRequestReader } from "./pr.mjs";
import { createJobTimingStore } from "./job-timing-store.mjs";
import { ciTimings, createJobTimingReader, createTimingReader } from "./timings.mjs";
import { createRunRecovery } from "./timing-runs.mjs";
import { parseRange } from "./time-range.mjs";
import { translateTasks, fillTranslations } from "./translate.mjs";
import { health } from "./health.mjs";
import { buildPrometheusMetrics, prometheusContentType, renderPrometheusMetrics } from "./prometheus.mjs";

import { existsSync } from "node:fs";
import { classify } from "./intent.mjs";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { setImmediate as nextTurn } from "node:timers/promises";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { selectEvidence } from "./explore.mjs";
import { enrichRows, flowItems, seriesSources } from "./series-v2.mjs";
import { indexEvidence, overview, ask } from "./metrics.mjs";
import { serveRepoIndex, serveV2, serveV2Write, isV2Write } from "./api-v2.mjs";
import { compareRepos, createRepoRegistry, repoPaths } from "./multi-repo.mjs";
import { createOrcaReader } from "./factory.mjs";
import { parseGitHistory } from "./evolution-v2.mjs";
import { evidenceStamp, liveEvents } from "./live-events.mjs";
import { fileStamp, readJsonFile } from "./json-store.mjs";
import { createRepoSettings, DEFAULT_REPO_SETTINGS } from "./repo-settings.mjs";
import { createAnnotations } from "./annotations.mjs";
import { createProposals } from "./proposals.mjs";
import { validateAskArtifacts } from "./ask-tools.mjs";
import { cachePath as translationCachePath } from "./translate.mjs";

const run = promisify(execFile);
const host = "127.0.0.1";
const recentWindowLimit = 8;
const githubLimit = 1000;
const MAX_GIT_COMMITS = 5000;
const DAY = 86400000;
const buildCacheLimit = 6;
const assets = existsSync(new URL("./dist/index.html", import.meta.url))
  ? "dist"
  : "public";
const files = new Map([
  ["/NOTICE.txt", ["NOTICE.txt", "text/plain"]],
  ["/", ["index.html", "text/html"]],
  ["/theme.js", ["theme.js", "text/javascript"]],
  ["/app.js", ["app.js", "text/javascript"]],
  ["/style.css", ["style.css", "text/css"]],
]);

export function reconcileClosed(items, closed) {
  const states = new Map((closed ?? []).map((pr) => [pr.number, pr]));
  return items.map((item) => {
    const pr = states.get(item.prNumber ?? item.pr);
    if (pr?.mergedAt && !item.landing)
      return {
        ...item,
        stage: "merged",
        landing: {
          mergedAt: pr.mergedAt,
          prNumber: pr.number,
          mergeCommitSha: pr.mergeCommit?.oid,
        },
      };
    const at = pr?.closedAt;
    if (
      !at ||
      item.landing ||
      item.stage === "merged" ||
      item.stage === "stopped" ||
      Date.parse(at) < Date.parse(item.updatedAt)
    )
      return item;
    return {
      ...item,
      stage: "stopped",
      updatedAt: at,
      history: [
        ...(item.history ?? []),
        { at, to: "stopped", cause: "PR closed without merge" },
      ],
    };
  });
}

function reviewNote(item, event) {
  if (event.cause !== "verdict" || !["in-progress", "stopped"].includes(event.to)) return;
  const source = event.noteOriginal || (event.to === "stopped" ? item.stop?.note : null) || event.note;
  if (typeof source === "string" && source.trim() && source.trim() !== "retry-limit-reached") return source;
}

async function readEvidenceList(path, bare, warnings) {
  if (!existsSync(path)) return null;
  try {
    const value = JSON.parse(await readFile(path, "utf8"));
    const items = bare && Array.isArray(value) ? value : bare || value.version === 1 ? value.items : null;
    if (Array.isArray(items) && items.every((item) => item && typeof item === "object")) return items;
  } catch {}
  warnings.push(basename(path) + " を読み込めません。");
  return null;
}

export async function collector(cwd, env = process.env) {
  async function command(bin, args, timeout = 25000) {
    const result = await run(bin, args, {
      cwd,
      timeout,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...env, GH_PROMPT_DISABLED: "1", GIT_OPTIONAL_LOCKS: "0" },
    });
    return result.stdout.trim();
  }
  const [common, checkout, headLogPath] = await Promise.all([
    command("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
    command("git", ["rev-parse", "--show-toplevel"]),
    command("git", ["rev-parse", "--path-format=absolute", "--git-path", "logs/HEAD"]),
  ]);
  const key = createHash("sha256")
    .update(resolve(common))
    .digest("hex")
    .slice(0, 12);
  const root =
    env.SVEGA_CACHE_DIR ||
    join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "svega");
  const remote = await command("git", ["remote", "get-url", "origin"]).catch(
    () => "",
  );
  const github =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(
      remote,
    )?.[1];
  const repo = github ?? basename(resolve(cwd));
  let translating = false;
  let retryAt = 0;
  const recentWindows = new Map();
  const refreshing = new Map();
  const local = { prs: null, runs: null, warnings: [], syncedAt: null };
  const repoRoot = join(root, "repos", key);
  const repoSettings = createRepoSettings({ root: repoRoot });
  let syncRevision = 0;
  let ciSource = "CI\nmain";
  const refreshMs = (seconds) => Math.min(60, Math.max(15, seconds || 60)) * 1000;
  const prometheusRefreshMs = 300000;
  const windowDate = (t) =>
    new Date(Math.max(-8640000000000000, t)).toISOString().slice(0, 10);
  function githubWindow(from, to) {
    const lo = windowDate(from - (to - from));
    const hi = windowDate(to);
    return { lo, hi, key: lo + ".." + hi };
  }

  function refresh(window, ci, force) {
    const { key } = window;
    if (!force && refreshing.has(key)) return refreshing.get(key);
    const pending = sync(key, ci).then((fetched) => {
      if (refreshing.get(key) === pending) {
        refreshing.delete(key);
        recentWindows.delete(key);
        recentWindows.set(key, { ...window, fetched, at: Date.now() });
        syncRevision++;
        if (recentWindows.size > recentWindowLimit)
          recentWindows.delete(recentWindows.keys().next().value);
      }
      return fetched;
    });
    refreshing.set(key, pending);
    return pending;
  }

  async function snapshot({ from, to, now, interval, force, taskAsk, settings, v2, timings, jobs }) {
    if (!github || env.VEGA_OFFLINE === "1") return local;
    const ci = { workflowName: settings.ciWorkflowName, branch: settings.ciBranch };
    const source = ci.workflowName + "\n" + ci.branch;
    if (source !== ciSource) {
      ciSource = source;
      recentWindows.clear();
      refreshing.clear();
    }
    const requested = githubWindow(from, to);
    if (force) return refresh(requested, ci, true);
    const windows = [...recentWindows.values()].reverse();
    const cover = windows.find((entry) =>
      entry.key === requested.key ||
      (!entry.fetched.truncated && entry.lo <= requested.lo && entry.hi >= requested.hi)
    );
    if (taskAsk) return cover?.fetched ?? local;
    if (cover && now - cover.at < interval) return cover.fetched;
    const fallback = cover ?? windows.find((entry) =>
      !entry.fetched.truncated && entry.lo <= requested.hi && entry.hi >= requested.lo
    );
    const window = requested.hi !== windowDate(now) || windows.some((entry) => entry.fetched.truncated)
      ? requested
      : githubWindow(Math.min(from, to - 30 * DAY), to);
    const pending = refresh(window, ci, false);
    if (jobs || (timings && cover?.fetched.runs == null)) return pending;
    if (fallback) return fallback.fetched;
    return env.VEGA_SWR === "1" || (v2 && windows.length) ? local : pending;
  }

  const listGitHub = async (args) => JSON.parse(
    await command("gh", [...args, "--repo", repo, "--limit", String(githubLimit)]),
  );
  const runListArgs = ({ branch, window }) => [
    "run", "list", "--branch", branch, "--event", "push", "--created", window,
    "--json", "workflowName,headSha,conclusion,status,createdAt,updatedAt,startedAt,databaseId,attempt",
  ];
  const recoverRuns = createRunRecovery((query) => listGitHub(runListArgs(query)), { limit: githubLimit });

  async function sync(window, ci) {
    await nextTurn();
    const warnings = [];
    let truncated = false;
    async function fetchRows(args, label) {
      try {
        const rows = await listGitHub(args);
        if (!Array.isArray(rows)) throw new Error();
        if (rows.length >= githubLimit) {
          truncated = true;
          warnings.push(
            label +
              " は取得上限の1,000件に達しました。長期間の集計は参考値です。",
          );
        }
        return rows;
      } catch {
        warnings.push(
          label + " を取得できません。gh の認証・接続を確認してください。",
        );
        return null;
      }
    }
    const [prs, runRows, closed] = await Promise.all([
      fetchRows(
        [
          "pr",
          "list",
          "--state",
          "merged",
          "--search",
          "merged:" + window + " sort:updated-desc",
          "--json",
          "number,title,createdAt,mergedAt,mergeCommit",
        ],
        "GitHub PR",
      ),
      fetchRows(
        runListArgs({ branch: ci.branch, window }),
        "GitHub CI",
      ),
      fetchRows(
        [
          "pr",
          "list",
          "--state",
          "all",
          "--json",
          "number,state,baseRefName,headRefName,isCrossRepository,closedAt,createdAt,mergedAt,mergeCommit",
        ],
        "GitHub 最新のPR状態",
      ),
    ]);
    return {
      closed,
      prs,
      runs: runRows?.filter((r) => r.workflowName === ci.workflowName) ?? null,
      runQuery: { ...ci, window },
      warnings,
      truncated,
      truncatedFeeds: {
        prs: Array.isArray(prs) && prs.length >= githubLimit,
        runs: Array.isArray(runRows) && runRows.length >= githubLimit,
        closed: Array.isArray(closed) && closed.length >= githubLimit,
      },
      syncedAt: new Date().toISOString(),
    };
  }
  const workPath = join(root, "repos", key, "evidence", "work.json");
  const logPath = join(root, "economics", key + ".jsonl");
  const verdictsPath = join(root, "repos", key, "evidence", "verdicts.json");
  const executionsPath = join(root, "economics", key + ".executions.json");
  const interventionsPath = join(repoRoot, "evidence", "interventions.json");
  const regressionsPath = join(repoRoot, "evidence", "regressions.json");
  const backtestsPath = join(repoRoot, "evidence", "backtests.json");
  const structuralFixesPath = join(repoRoot, "evidence", "structural-fixes.json");
  const readJobTimings = createJobTimingReader(async (id, attempt) => JSON.parse(await command("gh", [
    "api", `repos/${repo}/actions/runs/${id}/attempts/${attempt}/jobs?per_page=100`,
  ], 5000)), createJobTimingStore(repoRoot, repo));
  const readTimings = createTimingReader(root, checkout, workPath, join(repoRoot, "evidence", "test-timings.jsonl"));
  const dispatchPath = join(repoRoot, "evidence", "dispatch.json");
  const holdsPath = join(repoRoot, "evidence", "holds.json");
  const holdDir = join(repoRoot, "evidence", "automation", "holds");
  const resolutionDir = join(repoRoot, "evidence", "automation", "resolutions");
  const shallowPath = join(common, "shallow");
  const evidenceStamps = () => Promise.all([
    workPath, logPath, verdictsPath, executionsPath, interventionsPath, regressionsPath,
    backtestsPath, structuralFixesPath, dispatchPath, holdsPath, holdDir, resolutionDir, headLogPath, shallowPath,
  ].map(evidenceStamp));
  const jsonNames = async (dir) => (await readdir(dir).catch(() => [])).filter((name) => name.endsWith(".json"));
  const readOrca = createOrcaReader({ checkout, repo, env });
  async function readHolds() {
    const [legacy, names, resolved] = await Promise.all([
      readJsonFile(holdsPath), jsonNames(holdDir), jsonNames(resolutionDir),
    ]);
    const stored = await Promise.all(names.filter((name) => !resolved.includes(name)).map(async (name) => {
      const path = join(holdDir, name);
      const [hold, info] = await Promise.all([readJsonFile(path), stat(path).catch(() => null)]);
      return { ...hold, id: name.slice(0, -5), recordedAt: info?.mtimeMs };
    }));
    const listed = Array.isArray(legacy) ? legacy : legacy?.items ?? legacy?.holds;
    return { items: [...(Array.isArray(listed) ? listed : []), ...stored] };
  }

  const noGitHistory = parseGitHistory("", MAX_GIT_COMMITS);
  let gitHistory = { key: "", ...noGitHistory };
  async function readGitCorrections() {
    const headSha = await command("git", ["rev-parse", "--verify", "--quiet", "HEAD"]).catch(() => "");
    if (!headSha) return noGitHistory;
    const grafts = (await readFile(shallowPath, "utf8").catch(() => "")).trim();
    const key = headSha + "\n" + grafts;
    if (gitHistory.key !== key) {
      const log = await command("git", [
        "log", "-z", "--format=%H%x00%ct%x00%s%x00%(trailers:only=true,unfold=true)",
        "--max-count=" + (MAX_GIT_COMMITS + 1), headSha, "--",
      ]).catch(() => "");
      if (!log) return noGitHistory;
      gitHistory = { key, ...parseGitHistory(log, MAX_GIT_COMMITS, { shallow: grafts.length > 0 }) };
    }
    return gitHistory;
  }

  async function prepare({ days, range, refreshSeconds, force, taskAsk, settings, v2 }) {
    const now = Date.now();
    const { from, to } = range ?? { from: now - days * DAY, to: now };
    const fetched = await snapshot({
      from, to, now, interval: refreshMs(refreshSeconds), force, taskAsk, v2,
      settings: settings ?? await repoSettings.get(),
    });
    const [stamps, translations] = await Promise.all([evidenceStamps(), fileStamp(translationCachePath(root))]);
    const stamp = [...stamps, translations].join("|") + "|" + (fetched.syncedAt ?? "-");
    return { now, from, to, fetched, stamp };
  }

  async function readDataset(fetched) {
    const { prs, runs, closed, warnings: notes, syncedAt, truncatedFeeds } = fetched;
    const warnings = [...notes];
    if (!prs) warnings.push("マージ数はローカルの記録のみです。");
    const [
      work, log, verdicts, executions, interventions, regressions, backtests, structuralFixes,
      { gitCorrections, gitCoverage },
    ] = await Promise.all([
      readFile(workPath, "utf8").catch(() => null),
      readFile(logPath, "utf8").catch(() => null),
      readJsonFile(verdictsPath),
      readEvidenceList(executionsPath, true, warnings),
      readEvidenceList(interventionsPath, false, warnings),
      readEvidenceList(regressionsPath, false, warnings),
      readEvidenceList(backtestsPath, false, warnings),
      readEvidenceList(structuralFixesPath, false, warnings),
      readGitCorrections(),
    ]);
    let items;
    try {
      items = JSON.parse(work)?.items;
    } catch {}
    const tasksAvailable = Array.isArray(items);
    if (!tasksAvailable) {
      warnings.push("タスク記録を読み込めません。");
      items = [];
    }
    const harnessModelLabels = new Map([
      ["codex", "Codex（モデル不明）"],
      ["devin", "Devin（モデル不明）"],
      ["claude", "Claude（モデル不明）"],
      ["gemini", "Gemini（モデル不明）"],
      ["cursor", "Cursor（モデル不明）"],
      ["opencode", "OpenCode（モデル不明）"],
      ["build", "Build（モデル不明）"],
      ["windsurf", "Windsurf（モデル不明）"],
      ["t3", "T3（モデル不明）"],
    ]);
    const normalizeModelTag = (model, fallback) => {
      if (typeof model !== "string" || !model.trim()) return fallback;
      const tag = model.trim().toLowerCase().replace(/\s+/g, "");
      if (tag === "none" || tag === "unknown") return "モデル未記録";
      return harnessModelLabels.get(tag) ?? model;
    };
    const samples = [];
    let invalid = 0;
    for (const line of (log ?? "").split("\n")) {
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line);
        if (
          typeof record?.passed === "boolean" &&
          Number.isFinite(Date.parse(record.timestamp))
        ) {
          const model = normalizeModelTag(record.model, record.model);
          samples.push(model === record.model ? record : { ...record, model });
        } else invalid++;
      } catch {
        invalid++;
      }
    }
    if (!samples.length || invalid)
      warnings.push(
        "レビュー記録が不足しています。読み取れた判定のみを集計します。",
      );
    const prDates = new Map(
      [...(closed ?? []), ...(prs ?? [])].map((p) => [p.number, p.createdAt]),
    );
    const reviewNotes = items.flatMap((item) =>
      (item.history ?? []).flatMap((event, index) => {
        const source = reviewNote(item, event);
        return source ? [{ id: `review:${item.id}:${event.at}:${index}`, note: source }]
          : [];
      }),
    );
    const translations = await translateTasks([...items, ...reviewNotes], root).catch(() => {
      warnings.push("翻訳を読み込めません。原文を表示します。");
      return new Map();
    });
    const missing = [
      ...items.flatMap((item) => {
        const entry = translations.get(item.id);
        return (item.title?.trim() && !entry?.titleJa) ||
          (item.contract?.trim() && !entry?.descriptionJa)
          ? [item]
          : [];
      }),
      ...reviewNotes.filter(({ id }) => !translations.get(id)?.noteJa),
    ];
    const normalizedItems = reconcileClosed(items, closed).map((item) => {
      const model = normalizeModelTag(item.model, "モデル未記録");
      return model === item.model ? item : { ...item, model };
    });
    const records = normalizedItems.map((item) => ({
      ...item,
      history: (item.history ?? []).map((event, index) => {
        const source = reviewNote(item, event);
        const noteJa = translations.get(`review:${item.id}:${event.at}:${index}`)?.noteJa;
        return {
          ...event,
          ...(noteJa ? { noteJa } : {}),
          ...(source && source !== event.note ? { noteOriginal: source } : {}),
        };
      }),
      prCreatedAt: prDates.get(
        item.landing?.prNumber ?? item.prNumber ?? item.pr,
      ),
      ...translations.get(item.id),
    }));
    const index = indexEvidence(records, samples, prs, runs, closed);
    return {
      records, samples, prs, runs, syncedAt, warnings, missing, index, truncatedFeeds, views: new Map(),
      enriched: { rows: enrichRows(index.rows, records, index.recordById), attempts: index.attempts },
      sources: seriesSources(records, samples, prs, runs, index),
      lifecycles: flowItems(records),
      verdicts: async () => Array.isArray(verdicts) ? verdicts : null,
      economics: {
        executions: (executions ?? []).map((row) => {
          const observed = row?.model?.observed;
          const model = normalizeModelTag(observed, observed);
          return model === observed ? row : { ...row, model: { ...row.model, observed: model } };
        }),
        interventions: interventions ?? [],
        regressions: regressions ?? [],
        availability: {
          samples: typeof log === "string",
          executions: executions !== null,
          interventions: interventions !== null,
          regressions: regressions !== null,
        },
      },
      evolution: {
        interventions: interventions ?? [],
        regressions: regressions ?? [],
        backtests: backtests ?? [],
        structuralFixes: structuralFixes ?? [],
        gitCorrections,
        gitCoverage,
        availability: {
          tasks: tasksAvailable,
          reviews: typeof log === "string",
          interventions: interventions !== null,
          regressions: regressions !== null,
          backtests: backtests !== null,
          structuralFixes: structuralFixes !== null,
          githubRuns: Array.isArray(runs),
          githubRunsTruncated: truncatedFeeds?.runs === true,
          gitHistory: gitCoverage.available,
        },
      },
      availability: {
        tasks: tasksAvailable,
        reviews: typeof log === "string",
        github: Array.isArray(prs) && Array.isArray(runs) &&
          truncatedFeeds?.prs !== true && truncatedFeeds?.runs !== true,
      },
    };
  }

  let dataset;
  async function loadDataset({ fetched, stamp, now }, taskAsk = false) {
    if (dataset?.stamp !== stamp) {
      const pending = readDataset(fetched);
      dataset = { stamp, pending };
      pending.catch(() => {
        if (dataset?.pending === pending) dataset = undefined;
      });
    }
    const data = await dataset.pending;
    if (!taskAsk && process.platform === "darwin" && env.VEGA_TRANSLATE !== "0") {
      const { missing } = data;
      if (missing.length && !translating && now >= retryAt) {
        translating = true;
        void fillTranslations(missing.slice(-16), root)
          .then(() => {
            retryAt = 0;
          })
          .catch(() => {
            retryAt = Date.now() + 300000;
          })
          .finally(() => {
            translating = false;
          });
      }
    }
    return data;
  }

  const collect = async (days, range, refreshSeconds = 60, force = false, taskAsk = false, chat) => {
    const prepared = await prepare({ days, range, refreshSeconds, force, taskAsk: taskAsk || chat?.engine === "metrics" });
    const { now, from, to } = prepared;
    const { records, runs, prs, syncedAt, index, warnings, missing } = await loadDataset(prepared, taskAsk || Boolean(chat));
    if (taskAsk) return { explore: selectEvidence(index, from, to, now) };
    const snapshot = overview({
      repo, now: to, observedAt: now, range: { from, to }, days, items: records, runs, index,
      warnings: missing.length && now < retryAt
        ? [...warnings, "一部のタスクを翻訳できません。macOS の翻訳言語と Swift を確認してください。"]
        : warnings,
    });
    return {
      ...snapshot,
      ...(chat ? { chatTasks: chatTaskIds(chat).flatMap((id) => {
        const row = snapshot.explore.rows.find((item) => item.id === id) ??
          index.rows.find((item) => item.id === id);
        return row ? [{ ...row, inWindow: Date.parse(row.mergedAt) >= from && Date.parse(row.mergedAt) < to }] : [];
      }) } : {}),
      statusSeries: statusSeries(records, snapshot.series),
      health: health({ ...snapshot.explore, ci: snapshot.ci, from, to }),
      syncedAt,
      source: prs ? "github" : "local",
    };
  };
  collect.v2 = async (range, refreshSeconds = 60, force = false, { relative = false, settings, timings = false, jobs = false, batch } = {}) => {
    if (jobs) {
      settings ??= await repoSettings.get();
      const fetched = await recoverRuns(await snapshot({ ...range, now: Date.now(), interval: refreshMs(refreshSeconds), force, settings, v2: true, jobs }));
      const result = await readJobTimings(fetched, range, batch);
      return {
        stamp: createHash("sha256").update(JSON.stringify(result)).digest("hex"),
        load: async () => ({ timingSamples: result.samples, jobCoverage: result.coverage, canLoadJobs: result.canLoad }),
      };
    }
    if (timings) {
      settings ??= await repoSettings.get();
      const [fetched, localTimings] = await Promise.all([
        snapshot({ ...range, now: Date.now(), interval: refreshMs(refreshSeconds), force, settings, v2: true, timings }).then(recoverRuns),
        readTimings(),
      ]);
      return {
        stamp: localTimings.stamp + "|" + (fetched.syncedAt ?? "-"),
        async load() {
          const { samples, warnings } = await localTimings.load();
          const ci = ciTimings(fetched.runs);
          if (fetched.runs === null) warnings.push("GitHub Actions の計測データを取得できませんでした。");
          if (fetched.truncatedFeeds?.runs) warnings.push("GitHub Actions の取得上限（1,000 件）に達したため、集計に含まれない実行があります。");
          return { timingSamples: [...samples, ...ci], timingWarnings: warnings };
        },
      };
    }
    const prepared = await prepare({ range, refreshSeconds, force, settings, v2: true });
    const id = relative
      ? "relative|" + Math.floor(range.to / 60_000) + "|" + (range.to - range.from)
      : range.from + "|" + range.to;
    return {
      stamp: prepared.stamp,
      repo,
      syncedAt: prepared.fetched.syncedAt,
      warnings: [...prepared.fetched.warnings],
      async load() {
        const data = await loadDataset(prepared);
        const { views, records, samples, prs, runs, sources, lifecycles, verdicts, index, economics, evolution } = data;
        if (!views.has(id)) {
          let selection;
          const evidence = () => selection ??= selectEvidence(data.enriched, range.from, range.to, prepared.now);
          views.set(id, {
            records, samples, prs, runs, sources, lifecycles, verdicts, economics, evolution,
            recordById: index.recordById,
            truncatedFeeds: data.truncatedFeeds,
            now: prepared.now,
            get rows() { return evidence().rows; },
            get enrichedRows() { return this.rows; },
            get attempts() { return evidence().attempts; },
          });
          if (views.size > buildCacheLimit) views.delete(views.keys().next().value);
        }
        return views.get(id);
      },
    };
  };
  async function refreshPrometheusCache() {
    const now = Date.now();
    const settings = await repoSettings.get();
    await snapshot({
      from: now - 30 * DAY,
      to: now,
      now,
      interval: 0,
      force: false,
      taskAsk: false,
      settings,
      v2: true,
    });
  }
  if (github && env.VEGA_OFFLINE !== "1" && env.VEGA_PROMETHEUS === "1") {
    void refreshPrometheusCache().catch(() => {});
    const timer = setInterval(() => {
      void refreshPrometheusCache().catch(() => {});
    }, prometheusRefreshMs);
    timer.unref();
  }

  collect.liveStamp = async () => [...await evidenceStamps(), syncRevision].join("|");

  collect.prometheus = async () => {
    const now = Date.now();
    const oldest = windowDate(now - 30 * DAY);
    const today = windowDate(now);
    const cached = [...recentWindows.values()].reverse().find((entry) =>
      entry.fetched && entry.lo <= oldest && entry.hi >= today && now - entry.at < 2 * prometheusRefreshMs
    )?.fetched ?? local;
    const [stamps, translations] = await Promise.all([evidenceStamps(), fileStamp(translationCachePath(root))]);
    const stamp = [...stamps, translations].join("|") + "|" + (cached.syncedAt ?? "-");
    const absent = (error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    };
    const readHeld = async () => {
      const [legacy, names] = await Promise.all([
        readFile(holdsPath, "utf8").then((body) => {
          const value = JSON.parse(body);
          if (!Array.isArray(Array.isArray(value) ? value : value.items ?? value.holds)) throw new Error("Invalid holds");
          return value;
        }, absent),
        readdir(holdDir).catch(absent),
        readdir(resolutionDir).catch(absent),
      ]);
      return legacy || names ? (await readHolds()).items : null;
    };
    const [data, timingHandle, holds] = await Promise.all([
      loadDataset({ fetched: cached, stamp, now }, true), readTimings(), readHeld().catch(() => null),
    ]);
    const timings = await timingHandle.load();
    return {
      now,
      records: data.records,
      samples: data.samples,
      prs: data.prs,
      runs: data.runs,
      timingSamples: [...timings.samples, ...ciTimings(cached.runs)],
      index: data.index,
      rows: data.enriched.rows,
      sources: data.sources,
      staleMinutes: (await repoSettings.get()).staleMinutes,
      availability: data.availability,
      economics: data.economics,
      holds,
      truncatedFeeds: {
        prs: cached.truncatedFeeds?.prs === true,
        runs: cached.truncatedFeeds?.runs === true,
      },
      githubSyncedAt: cached.syncedAt ?? null,
    };
  };
  collect.factory = async ({ force }) => {
    const [dispatch, holds, interventions, orca] = await Promise.all([
      readJsonFile(dispatchPath), readHolds(), readJsonFile(interventionsPath), readOrca({ force }),
    ]);
    return { dispatch, holds, interventions, orca };
  };
  collect.id = key;
  collect.repo = repo;
  collect.checkout = checkout;
  collect.repoSettings = repoSettings;
  collect.conversations = createConversations({ root: repoRoot });
  collect.annotations = createAnnotations({ root: repoRoot });
  collect.proposals = createProposals({ root: repoRoot });
  collect.ai = createAI({ root: join(root, "repos", key), env });
  collect.pr = createPullRequestReader({
    root,
    repo,
    command,
    offline: !github || env.VEGA_OFFLINE === "1",
  });
  return collect;
}

async function readJson(req, limit = 100000, { strict = false } = {}) {
  const parts = [];
  let size = 0;
  for await (const part of strict ? req.iterator({ destroyOnReturn: false }) : req) {
    size += part.length;
    if (size > limit) throw new RangeError();
    parts.push(part);
  }
  const body = Buffer.concat(parts);
  const input = JSON.parse(strict ? new TextDecoder("utf-8", { fatal: true }).decode(body) : body.toString("utf8"));
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new RangeError();
  return input;
}

function parseAllowedOrigins(raw) {
  const origins = new Map();
  for (const entry of String(raw ?? "").split(",")) {
    const value = entry.trim();
    if (!value) continue;
    const url = new URL(value);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.pathname !== "/" ||
      url.search ||
      url.hash ||
      url.username ||
      url.password
    ) {
      throw new RangeError("Invalid allowed origin: " + entry);
    }
    origins.set(url.host, url.origin);
  }
  return origins;
}

async function sendAsk(req, res, send, request, metadata, json, fail, chat = false) {
  const acceptsStream = req.headers.accept?.split(",").some((value) =>
    value.trim().toLowerCase() === "application/x-ndjson");
  if (acceptsStream) {
    const controller = new AbortController();
    const { signal } = controller;
    const abort = () => controller.abort();
    res.once("close", abort);
    if (res.destroyed) abort();
    const delta = async (text) => {
      signal.throwIfAborted();
      if (!res.headersSent)
        res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8" });
      await new Promise((resolve, reject) => {
        res.write(JSON.stringify({ type: "delta", text }) + "\n", (error) => error ? reject(error) : resolve());
      });
    };
    try {
      signal.throwIfAborted();
      const answer = await send(request, { signal, delta });
      if (signal.aborted) return;
      if (answer === null) return fail(409);
      if (typeof answer === "string") await delta(answer);
      return res.end(JSON.stringify({ type: "done", ...metadata }) + "\n");
    } catch {
      if (signal.aborted) return;
      if (!res.headersSent) return fail(502);
      return res.end(JSON.stringify({ type: "error" }) + "\n");
    } finally {
      res.off("close", abort);
    }
  }
  try {
    const answer = await send(request);
    if (answer === null) return fail(409);
    const { prUnavailable, ...sources } = metadata;
    return json({ answer, ...(chat ? sources : metadata) });
  } catch {
    return fail(502);
  }
}

export function dashboard(source, { allowedOrigins, prometheus = false } = {}) {
  const registry = source.select ? source : createRepoRegistry(source);
  const streams = new Map(registry.entries.map(({ id, collect }) => [id, collect.liveStamp && liveEvents(collect.liveStamp)]));
  const extraOrigins = parseAllowedOrigins(allowedOrigins);
  const withTaskAsk = (collect, settings) => collect.ai.prepareTaskAsk
    ? { ...settings, taskAsk: { apple: collect.ai.taskAskApple } }
    : settings;
  return createServer(async (req, res) => {
    const address = host + ":" + req.socket.localPort;
    const origin = req.headers.host === address
      ? "http://" + address
      : extraOrigins.get(req.headers.host);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    const fail = (status) => res.writeHead(status).end();
    if (!origin || (req.headers.origin && req.headers.origin !== origin))
      return fail(403);
    const json = (data) =>
      res
        .writeHead(200, { "Content-Type": "application/json; charset=utf-8" })
        .end(JSON.stringify(data));
    try {
      const url = new URL(req.url, origin);
      const isRepoIndex = /^\/api\/v2\/repos(?:\/compare)?$/.test(url.pathname);
      const isScoped = !isRepoIndex && /^\/(?:api\/|metrics$)/.test(url.pathname);
      const selected = isScoped ? registry.select(url.searchParams) : registry.entries[0];
      if (!selected) return fail(404);
      const { collect } = selected;
      if (isScoped && url.searchParams.has("repo")) url.searchParams.delete("repo");
      if (isConversationRoute(url.pathname))
        return await serveConversations({ req, res, url, service: collect.conversations, origin, readJson });
      if (url.pathname.startsWith("/api/v2/") && isV2Write(req.method, url.pathname))
        return await serveV2Write({ req, res, url, collect, origin, readJson });
      if (
        req.method === "POST" &&
        ["/api/settings", "/api/generate", "/api/ask", "/api/task-ask"].includes(url.pathname)
      ) {
        if (
          req.headers.origin !== origin ||
          req.headers["content-type"] !== "application/json"
        )
          return fail(403);
        let input;
        try {
          input = await readJson(req, ["/api/ask", "/api/task-ask"].includes(url.pathname) ? conversationBodyLimit : undefined);
        } catch {
          return fail(400);
        }
        if (url.pathname === "/api/settings") {
          try {
            return json(withTaskAsk(collect, await collect.ai.save(input)));
          } catch {
            return fail(400);
          }
        }
        if (url.pathname === "/api/ask") {
          if (!url.searchParams.has("q")) {
            if (!validChat(input)) return fail(400);
            let range;
            try {
              range = chatRange(url.searchParams, input, Date.now());
            } catch {
              return fail(400);
            }
            const metrics = input.engine === "metrics";
            const reference = ({ sources, artifacts, trends }) => input.includeReference === false
              ? { sources, prUnavailable: false, artifacts: validateAskArtifacts(), trends: [] }
              : { sources, prUnavailable: false, artifacts, trends };
            const model = metrics ? null : await collect.ai?.prepareChat?.(input.engine, input.route);
            if (!metrics && !model) return fail(409);
            if (res.destroyed) return;
            if (!metrics && input.includeReference === false) {
              const { question, turns } = input;
              return await sendAsk(req, res, model, { question, turns }, reference({ sources: [] }), json, fail, true);
            }
            const snapshot = await collect((range.to - range.from) / 86400000, range, 60, false, false, input);
            if (metrics) {
              const result = chatMetrics(snapshot, range, input);
              return await sendAsk(req, res, async () => result.answer, null, reference(result), json, fail, true);
            }
            const repoComparison = comparesRepos(input) ? await compareRepos(registry.entries, {
              from: range.from, to: range.to, staleMinutes: DEFAULT_REPO_SETTINGS.staleMinutes,
              sloWindowDays: DEFAULT_REPO_SETTINGS.slo.windowDays, sloTarget: DEFAULT_REPO_SETTINGS.slo.ciTarget,
            }, Date.now()) : undefined;
            const result = chatContext(snapshot, range, input, { repoComparison });
            return await sendAsk(req, res, model, result.request, reference(result), json, fail, true);
          }
          const q = url.searchParams.get("q")?.trim() ?? "";
          if (Object.keys(input).length !== 0 || !q || q.length > 500) return fail(400);
          try {
            const range = parseRange(url.searchParams, Date.now());
            const seconds = Number(url.searchParams.get("refresh") ?? 60);
            if (!Number.isSafeInteger(seconds) || seconds < 0) return fail(400);
            const snapshot = await collect((range.to - range.from) / 86400000, range, seconds, url.searchParams.get("force") === "1");
            const routed = await collect.ai?.ask?.(q) ?? q;
            const result = ask(snapshot, routed);
            const enrichment = chatEnrichment(snapshot, range, { question: routed });
            return json({ ...result, sources: withCitations(result.sources, enrichment.trends), ...enrichment });
          } catch {
            return fail(503);
          }
        }
        if (url.pathname === "/api/task-ask") {
          if (!input || !validTaskAsk(input) || !url.searchParams.has("from") || !url.searchParams.has("to"))
            return fail(400);
          let range;
          try {
            range = parseRange(url.searchParams, Date.now());
          } catch {
            return fail(400);
          }
          const snapshot = await collect((range.to - range.from) / 86400000, range, 60, false, true);
          const row = (snapshot.explore?.rows ?? []).find(({ id }) => id === input.taskId);
          if (!row) return fail(404);
          const send = await collect.ai?.prepareTaskAsk?.(input.engine, input.route);
          if (!send) return fail(409);
          let pr;
          if (input.includePr && Number.isSafeInteger(row.pr) && row.pr > 0) {
            try {
              pr = await collect.pr.raw(row.pr);
            } catch {}
          }
          const { request, sources, truncated } = taskAskContext(row, pr, input);
          return await sendAsk(req, res, send, request, {
            sources, prUnavailable: input.includePr && !pr, ...(truncated && { truncated }),
          }, json, fail);
        }
        const { provider, model, mode, kind, title, body, operation } = input;
        const effort = input.effort ?? "default";
        if (
          !["summary", "translation", "list-title-translation", "detail-title-translation"].includes(operation) ||
          !["auto", "manual", "detail", "list"].includes(mode) ||
          (kind === "review" && !validReviewTranslation(input))
        )
          return fail(400);
        const current = await collect.ai.settings();
        const route = routeForOperation(current, operation);
        if (
          route.provider !== provider ||
          route.model !== model ||
          (route.effort ?? "default") !== effort ||
          route.mode !== mode
        )
          return fail(409);
        try {
          return json(
            await collect.ai.generate({ kind, title, body, operation, effort, mode, provider, model }),
          );
        } catch {
          return fail(502);
        }
      }
      if (req.method !== "GET") return fail(405);
      if (isRepoIndex) return await serveRepoIndex({ res, url, registry, now: Date.now() });
      if (url.pathname === "/api/v2/stream") {
        if (req.headers["sec-fetch-site"] && req.headers["sec-fetch-site"] !== "same-origin")
          return fail(403);
        const subscribe = streams.get(selected.id);
        return subscribe ? subscribe(res) : fail(404);
      }
      if (url.pathname === "/metrics" && prometheus && typeof collect.prometheus === "function") {
        const body = renderPrometheusMetrics(buildPrometheusMetrics(await collect.prometheus()));
        return res
          .writeHead(200, { "Content-Type": prometheusContentType })
          .end(body);
      }
      if (url.pathname === "/api/settings")
        return json(withTaskAsk(collect, await collect.ai.settings()));
      if (url.pathname === "/api/pr") {
        const number = url.searchParams.get("number");
        if (!/^[1-9]\d{0,9}$/.test(number)) return fail(400);
        return json(
          await collect.pr(
            Number(number),
            url.searchParams.get("quick") === "1",
          ),
        );
      }
      if (url.pathname === "/favicon.ico") return res.writeHead(204).end();
      const file = files.get(url.pathname);
      if (file) {
        const body = await readFile(
          new URL("./" + assets + "/" + file[0], import.meta.url),
        );
        return res
          .writeHead(200, { "Content-Type": file[1] + "; charset=utf-8" })
          .end(body);
      }
      if (url.pathname.startsWith("/api/v2/"))
        return await serveV2({ req, res, url, collect, now: Date.now() });
      if (!["/api/overview", "/api/ask"].includes(url.pathname))
        return fail(404);
      let range;
      try {
        range = parseRange(url.searchParams, Date.now());
      } catch {
        return fail(400);
      }
      const q = (url.searchParams.get("q") ?? "").trim();
      if (url.pathname === "/api/ask" && (!q || q.length > 500))
        return fail(400);
      const seconds = Number(url.searchParams.get("refresh") ?? 60);
      if (!Number.isSafeInteger(seconds) || seconds < 0) return fail(400);
      const snapshot = await collect(
        (range.to - range.from) / 86400000,
        range,
        seconds,
        url.searchParams.get("force") === "1",
      );
      const data = url.pathname === "/api/ask" ? ask(snapshot, q) : snapshot;
      return res
        .writeHead(200, { "Content-Type": "application/json; charset=utf-8" })
        .end(JSON.stringify(data));
    } catch {
      return fail(503);
    }
  });
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  const port = Number(process.env.PORT ?? 4310);
  const [primary, ...others] = repoPaths(process.argv.slice(2), process.env, process.cwd());
  const open = (path) => collector(path, { VEGA_SWR: "1", ...process.env });
  const skip = (path) => () => void process.stderr.write("Vega · skipped " + path + " (cannot read it as a Git repository)\n");
  const extra = others.map((path) => open(path).catch(skip(path)));
  dashboard([await open(primary), ...await Promise.all(extra)].filter(Boolean), {
    allowedOrigins: process.env.VEGA_ALLOWED_ORIGIN,
    prometheus: process.env.VEGA_PROMETHEUS === "1",
  }).listen(port, host, () =>
    process.stdout.write("Vega · http://" + host + ":" + port + "/\n"),
  );
}
