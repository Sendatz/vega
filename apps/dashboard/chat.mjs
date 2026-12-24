import { detectTrends, executeAskTool, suggestAskArtifacts, UNTRUSTED_DATA_INSTRUCTION } from "./ask-tools.mjs";
import { validHistory, validPrompt } from "./conversation.mjs";
import { ask } from "./metrics.mjs";
import { parseRange, resolveRange } from "./time-range.mjs";
import { isOverallQuestion } from "./intent.mjs";

const fields = (value, keys) => value && typeof value === "object" &&
  !Array.isArray(value) && Object.keys(value).every((key) => keys.includes(key));
const text = (value, max = 8000) => typeof value === "string" && value.length <= max && Boolean(value.trim());

export function validChat(input) {
  return fields(input, ["question", "turns", "engine", "route", "includeReference"]) && validPrompt(input.question) &&
    validHistory(input.turns) && input.turns.every((turn) => fields(turn, ["question", "answer"])) &&
    (input.includeReference === undefined || typeof input.includeReference === "boolean") &&
    (input.engine === "configured"
      ? fields(input.route, ["provider", "model", "effort"]) &&
        ["openai", "claude", "gemini", "ollama"].includes(input.route.provider) &&
        text(input.route.model, 128) && text(input.route.effort, 32)
      : ["apple", "metrics"].includes(input.engine) && input.route === undefined);
}

const day = 86400000;
const jst = 9 * 3600000;
const minutes = { 分: 1, 時間: 60, 日: 1440, 週間: 10080 };
const english = { minute: "分", hour: "時間", day: "日", week: "週間" };

function period(question, now, model) {
  const value = question.normalize("NFKC");
  const reset = /選択(?:した)?期間|表示期間|\b(?:selected|dashboard) (?:range|period)\b/i;
  const unsupported = /(?:直近|過去|最近の?|この)\s*\d+(?:\.\d+)?\s*(?:年|[かカヶ箇]月)|\b(?:last|past|previous)\s+\d+(?:\.\d+)?\s*(?:months?|years?)\b/i;
  const calendar = /昨日|今日|\b(?:yesterday|today)\b/i;
  const jp = /(?:直近|過去|最近の?|この)\s*([+-]?\d+(?:\.\d+)?)\s*(週間|時間|分|日)/;
  const en = /\b(?:last|past|previous)\s+([+-]?\d+(?:\.\d+)?)\s*(minute|hour|day|week)s?\b/i;
  const match = [reset, calendar, jp, en, ...(model ? [unsupported] : [])].map((pattern) => pattern.exec(value))
    .filter(Boolean).sort((a, b) => b.index - a.index)[0];
  if (!match) return undefined;
  if (reset.test(match[0]) || unsupported.test(match[0])) return null;
  if (calendar.test(match[0])) {
    const midnight = Math.floor((now + jst) / day) * day - jst;
    const yesterday = /昨日|yesterday/i.test(match[0]);
    return {
      from: yesterday ? midnight - day : midnight, to: yesterday ? midnight : now,
      label: yesterday ? "昨日（JST）" : "今日（JST）",
    };
  }
  const count = Number(match[1]);
  const unit = english[match[2].toLowerCase()] ?? match[2];
  return { from: now - count * minutes[unit] * 60000, to: now, label: `直近${count}${unit}` };
}

export function chatRange(params, { question, turns, engine }, now) {
  if ([...params.keys()].some((key) => key !== "from" && key !== "to") ||
      !params.has("from") || !params.has("to")) throw new RangeError("Invalid chat range");
  const validate = (range) => {
    if (range.to - range.from > 365 * day) throw new RangeError("Chat range exceeds 365 days");
    return range;
  };
  const selected = validate(parseRange(params, now));
  for (const query of [question, ...turns.map((turn) => turn.question).reverse()]) {
    const requested = period(query, now, engine === "configured" || engine === "apple");
    if (requested === null) break;
    if (requested) {
      try {
        return { ...validate(resolveRange(requested, now)), label: requested.label };
      } catch (error) {
        if (!engine || engine === "metrics") throw error;
        break;
      }
    }
  }
  return { ...selected, label: "選択期間" };
}

const clean = (value, max) => typeof value === "string" ? value
  .replace(/(?:\w+:\/\/|www\.)[^\s)\]>]+/gi, "[URL]")
  .replace(/\b(?:sk-|gh[pousr]_|github_pat_|AIza)[\w-]+/g, "[redacted]")
  .replace(/\b(?:token|password|secret|api[_ -]?key)\s*[:=]\s*\S+/gi, "[redacted]")
  .slice(0, max) : null;
const ids = (question) => question.toLowerCase().match(/\btask-[a-z0-9_-]+/g) ?? [];
const top = (rows, key, limit) => rows.filter((row) => Number.isFinite(row[key]) && row[key] > 0)
  .sort((a, b) => b[key] - a[key]).slice(0, limit);
function group(rows, key, limit) {
  const counts = new Map();
  for (const row of rows) {
    const label = clean(row[key], 80);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const sorted = [...counts].sort((a, b) => b[1] - a[1]);
  return { counts: sorted.slice(0, limit), other: sorted.slice(limit).reduce((sum, [, count]) => sum + count, 0) };
}

export function chatTaskIds({ question, turns }) {
  return ([question, ...turns.map((turn) => turn.question).reverse()]
    .map(ids).find((matches) => matches.length) ?? []).slice(0, 8);
}

export function chatEnrichment(snapshot, range, { question } = {}) {
  const rangeQuery = "from=" + range.from + "&to=" + range.to;
  const trends = detectTrends({ snapshot, rangeParams: rangeQuery });
  return { trends, artifacts: suggestAskArtifacts(question, { trends, rangeQuery }) };
}
export const comparesRepos = ({ question, turns }) => [question, ...turns.map((turn) => turn.question)]
  .some((text) => suggestAskArtifacts(text).chart?.id === "repos-compare");
export const withCitations = (sources, trends) =>
  [...new Set([...sources, ...trends.flatMap((trend) => trend.citations)])].slice(0, 24);

export function chatContext(snapshot, range, { question, turns, engine }, { repoComparison } = {}) {
  const apple = engine === "apple";
  const limit = apple ? 2 : 8;
  const rows = snapshot.explore?.rows ?? [];
  const periodRows = rows.filter((row) => row.inWindow);
  const active = rows.filter((row) => row.active);
  const selected = chatTaskIds({ question, turns });
  const details = (snapshot.chatTasks ?? rows.filter((row) => selected.includes(row.id))).slice(0, limit);
  const waits = top(active, "stageMinutes", limit);
  const slow = top(periodRows, "minutes", limit);
  const issues = top(snapshot.tasks ?? [], "failures", limit);
  const record = (row) => ({
    id: clean(row.id, 128), stage: clean(row.stage, 80), model: clean(row.model, 80),
    minutes: row.minutes, stageMinutes: row.stageMinutes, failures: row.failures,
  });
  const { trends, artifacts } = chatEnrichment(snapshot, range, { question });
  const context = {
    range,
    untrustedDataNotice: UNTRUSTED_DATA_INSTRUCTION,
    trends: trends.slice(0, 5),
    toolObservations: executeAskTool("get_task_evidence",
      { limit: apple ? 2 : 4, ...(selected[0] ? { taskId: selected[0] } : {}) }, { snapshot }).rows,
    ...(repoComparison && { repositoryComparison: {
      normalization: repoComparison.normalization, total: repoComparison.repos.length,
      rows: executeAskTool("compare_repositories", { limit: apple ? 4 : 8 }, { repoComparison }).rows,
    } }),
    ...(apple && { verifiedBrief: `${range.label}。 ${ask(snapshot, "今どんな感じ？").answer}` +
      (Number.isFinite(snapshot.current?.cycle) ? ` タスク作成からマージまでの中央値は ${snapshot.current.cycle} 分です。` : "") }),
    coverage: { source: snapshot.source, observedAt: snapshot.updatedAt, warnings: snapshot.warnings?.length ?? 0 },
    period: {
      current: snapshot.current, previous: snapshot.previous, ci: snapshot.health?.ci ?? snapshot.ci,
      cycle: snapshot.health?.cycle, byModel: group(periodRows, "model", limit),
      slow: slow.map(record), issues: issues.map(record),
    },
    workInProgress: {
      counts: snapshot.health?.wip, byStage: group(active, "stage", limit),
      byModel: group(active, "model", limit), longestWaits: waits.map(record),
    },
    tasks: details.map((row) => ({
      ...record(row), title: clean(row.titleJa || row.title, 160), createdAt: row.createdAt,
      mergedAt: row.mergedAt, ci: clean(row.ci, 40), active: row.active, inWindow: row.inWindow,
    })),
  };
  const sources = ["Vega · " + range.label, ...new Set(details
    .map((row) => row.id).filter((id) => /^[a-z0-9_-]{1,128}$/i.test(id)).map((id) => "task:" + id))];
  return {
    sources: withCitations(sources, trends),
    artifacts,
    trends,
    request: { context, turns, question },
  };
}

export function chatMetrics(snapshot, range, { question, turns }) {
  const queries = [question, ...turns.map((turn) => turn.question).reverse()];
  let result;
  const unsupported = ask(snapshot, "").answer;
  for (const query of queries) {
    const topic = query.replace(/(?:直近|過去|最近の?|この)\s*\d+\s*(週間|時間|分|日)/g, "").trim();
    if (!topic || /^(?:だと|では|なら)[？?]?$/.test(topic)) continue;
    const canonical = /\b(?:merge[ds]?|throughput|progress)\b/i.test(topic) ? "マージ" : topic;
    const candidate = ask(snapshot, isOverallQuestion(topic) ? topic : canonical);
    result ??= candidate;
    if (candidate.answer !== unsupported) {
      result = candidate;
      break;
    }
  }
  result ??= ask(snapshot, "今どんな感じ？");
  const { trends, artifacts } = chatEnrichment(snapshot, range, { question });
  const sources = result.sources.map((source) => source.replace(/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/(\d+)$/, "pr:$1"));
  return { ...result, answer: `${range.label}。 ${result.answer}`, sources: withCitations(sources, trends), artifacts, trends };
}
