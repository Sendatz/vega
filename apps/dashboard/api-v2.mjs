import { createHash } from "node:crypto";
import { buildTimings } from "./timings.mjs";
import { buildEconomics } from "./economics-v2.mjs";
import { buildFactory } from "./factory.mjs";
import { buildEvolution } from "./evolution-v2.mjs";
import { statusSeries } from "./status.mjs";
import { parseRange } from "./time-range.mjs";
import { DEFAULT_TZ_OFFSET_MS, MAX_BUCKETS } from "./buckets.mjs";
import { AnnotationLimitError } from "./annotations.mjs";
import { DEFAULT_REPO_SETTINGS } from "./repo-settings.mjs";
import { compareProposalRollout } from "./proposals.mjs";
import { buildNotifications } from "./notifications.mjs";
import { compareRepos } from "./multi-repo.mjs";
import {
  buildDistribution,
  buildEvents,
  buildFlow,
  buildLive,
  buildMeta,
  buildSeries,
  buildSlo,
  buildTaskDetail,
  buildTasksList,
  enrichRows,
  tzLabel,
} from "./series-v2.mjs";

const DAY = 86_400_000;
const TASK_FILTERS = ["stage", "ci", "model", "kind", "owner", "active", "failed", "staleMinutes", "q", "passed"];

function matchesTag(header, tag) {
  if (!header) return false;
  return header
    .split(",")
    .map((part) => part.trim().replace(/^W\//, ""))
    .some((part) => part === "*" || part === tag);
}

function numeric(params, name, fallback, { min, max }) {
  const raw = params.get(name);
  if (raw === null) return fallback;
  const value = Number(raw);
  if (!/^-?\d+$/.test(raw) || value < min || value > max)
    throw new RangeError("Invalid " + name);
  return value;
}

function resolveRange(url, route, now, settings) {
  const params = url.searchParams;
  if (route === "slo") {
    const windowDays = numeric(params, "windowDays", settings.slo.windowDays, { min: 1, max: 90 });
    return { from: now - windowDays * DAY, to: now };
  }
  return parseRange(params, now);
}

const WRITE_ROUTES = /^(?:repo-settings|annotations|annotations\/[^/]+|proposals|proposals\/[^/]+\/(?:decide|link-task))$/;

export const isV2Write = (method, pathname) =>
  method !== "GET" && WRITE_ROUTES.test(pathname.slice("/api/v2/".length));

const sendJson = (res, status, data) => {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
};

function optionalTime(params, name) {
  const raw = params.get(name);
  if (raw === null) return undefined;
  if (!/^-?\d{1,16}$/.test(raw)) throw new RangeError("Invalid " + name);
  return Number(raw);
}

export async function serveV2Write({ req, res, url, collect, origin, readJson }) {
  const fail = (status) => {
    res.writeHead(status);
    res.end();
  };
  const route = url.pathname.slice("/api/v2/".length);
  const target = /^annotations\/([^/]+)$/.exec(route);
  const proposal = /^proposals(?:\/([^/]+)\/(decide|link-task))?$/.exec(route);
  const service = route === "repo-settings" ? collect.repoSettings : proposal ? collect.proposals : collect.annotations;
  if (!service) return fail(404);
  const allowed = target ? "DELETE" : "POST";
  if (req.method !== allowed) return fail(405);
  if (req.headers.origin !== origin) return fail(403);
  if (!target) {
    if (req.headers["content-type"] !== "application/json") return fail(403);
    let input;
    try {
      input = await readJson(req);
    } catch {
      return fail(400);
    }
    try {
      if (route === "repo-settings") return sendJson(res, 200, await service.save(input));
      if (proposal?.[1]) {
        const method = proposal[2] === "decide" ? "decide" : "linkTask";
        return sendJson(res, 200, await service[method](decodeURIComponent(proposal[1]), input));
      }
      return sendJson(res, 201, await service.create(input));
    } catch (error) {
      if (error instanceof AnnotationLimitError) return fail(409);
      if (error instanceof RangeError || error instanceof URIError) return fail(400);
      throw error;
    }
  }
  let id;
  try {
    id = decodeURIComponent(target[1]);
  } catch {
    return fail(400);
  }
  if (!(await service.remove(id))) return fail(404);
  return sendJson(res, 200, { deleted: id });
}

const evolutionInput = (ctx) => ({
  records: ctx.records,
  runs: ctx.runs,
  ...(ctx.evolution ?? {}),
  interventions: ctx.evolution?.interventions ?? ctx.economics?.interventions ?? [],
  regressions: ctx.evolution?.regressions ?? ctx.economics?.regressions ?? [],
  availability: {
    tasks: true,
    reviews: ctx.economics?.availability?.samples ?? true,
    interventions: ctx.economics?.availability?.interventions ?? false,
    regressions: ctx.economics?.availability?.regressions ?? false,
    backtests: false,
    structuralFixes: false,
    githubRuns: Array.isArray(ctx.runs),
    ...(ctx.evolution?.availability ?? {}),
  },
});

const contextRows = (ctx) => ctx.enrichedRows ?? enrichRows(ctx.rows, ctx.records);

async function loadRecent(collect, now, days, settings) {
  const handle = await collect.v2?.({ from: now - days * DAY, to: now }, 60, false, { relative: true, settings });
  return handle?.load();
}

async function serveProposals(res, collect, now) {
  const proposals = await collect.proposals.list();
  const settings = (await collect.repoSettings?.get()) ?? DEFAULT_REPO_SETTINGS;
  const ctx = await loadRecent(collect, now, 30, settings);
  const available = ctx?.evolution?.availability?.regressions ?? ctx?.economics?.availability?.regressions;
  const regressions = available ? ctx.evolution?.regressions ?? ctx.economics?.regressions ?? [] : null;
  return sendJson(res, 200, {
    proposals: proposals.map((proposal) => ({
      ...proposal, rollout: compareProposalRollout(proposal, { records: ctx?.records ?? [], regressions, now }),
    })),
  });
}

async function serveNotifications(res, collect, now) {
  const settings = (await collect.repoSettings?.get()) ?? DEFAULT_REPO_SETTINGS;
  if (!settings.notificationsEnabled) return sendJson(res, 200, buildNotifications({ enabled: false, now }));
  const { windowDays, ciTarget } = settings.slo;
  const days = Math.max(30, windowDays);
  const [ctx, factory] = await Promise.all([loadRecent(collect, now, days, settings), collect.factory?.({ force: false })]);
  if (!ctx) return sendJson(res, 200, buildNotifications({ enabled: true, now }));
  const rows = contextRows(ctx);
  return sendJson(res, 200, buildNotifications({
    enabled: true,
    slo: buildSlo({ rows, windowDays, target: ciTarget ?? 99, now }),
    factory: buildFactory({ ...factory, records: ctx.records, rows, staleMinutes: settings.staleMinutes, now: ctx.now }),
    evolution: buildEvolution({ ...evolutionInput(ctx), from: now - days * DAY, to: now }),
    now,
  }));
}

export async function serveRepoIndex({ res, url, registry, now }) {
  if (url.pathname === "/api/v2/repos") return sendJson(res, 200, registry.describe());
  const params = url.searchParams;
  try {
    const staleMinutes = numeric(params, "staleMinutes", 1440, { min: 1, max: 525_600 });
    const sloWindowDays = numeric(params, "windowDays", 7, { min: 1, max: 90 });
    const sloTarget = Number(params.get("target") ?? 99);
    if (!(sloTarget > 0 && sloTarget <= 100)) throw new RangeError("Invalid target");
    const normalization = { ...parseRange(params, now), staleMinutes, sloWindowDays, sloTarget };
    return sendJson(res, 200, await compareRepos(registry.entries, normalization, now));
  } catch (error) {
    if (error instanceof RangeError) return res.writeHead(400).end();
    throw error;
  }
}

export async function serveV2({ req, res, url, collect, now }) {
  const send = (status, body, headers = {}) => {
    res.writeHead(status, headers);
    res.end(body);
  };
  const route = url.pathname.slice("/api/v2/".length);
  const detail = /^tasks\/([^/]+)$/.exec(route);
  if (route === "proposals") return collect.proposals ? serveProposals(res, collect, now) : send(404);
  if (route === "notifications") return serveNotifications(res, collect, now);
  if (route === "repo-settings" || route === "annotations") {
    const service = route === "repo-settings" ? collect.repoSettings : collect.annotations;
    if (!service) return send(404);
    try {
      if (route === "repo-settings") return sendJson(res, 200, await service.get());
      const from = optionalTime(url.searchParams, "from");
      const to = optionalTime(url.searchParams, "to");
      return sendJson(res, 200, {
        annotations: await service.list({
          ...(from === undefined ? {} : { from }),
          ...(to === undefined ? {} : { to }),
        }),
      });
    } catch (error) {
      if (error instanceof RangeError) return send(400);
      throw error;
    }
  }
  if (
    !collect.v2 ||
    !["meta", "series", "flow", "distribution", "events", "tasks", "live", "slo", "timings", "economics", "factory", "evolution"].includes(route) &&
      !detail
  )
    return send(404);
  const params = url.searchParams;
  const settings = (await collect.repoSettings?.get()) ?? DEFAULT_REPO_SETTINGS;
  try {
    const tzOffsetMs = numeric(params, "tzOffsetMin", DEFAULT_TZ_OFFSET_MS / 60_000, { min: -840, max: 840 }) * 60_000;
    const range = route === "meta" ? { from: now - DAY, to: now } : resolveRange(url, route, now, settings);
    const seconds = numeric(params, "refresh", 60, { min: 0, max: 86_400 });
    const relative =
      ["live", "slo", "meta", "factory"].includes(route) || !(params.has("from") && params.has("to"));
    const jobs = route === "timings" && params.get("jobs") === "os";
    const batch = params.get("batch") ?? "";
    const handle = await collect.v2(range, seconds, params.get("force") === "1", {
      relative, settings,
      ...(route === "timings" ? { timings: true, jobs, ...(/^[\w-]{1,64}$/.test(batch) ? { batch } : {}) } : {}),
    });
    const factory = route === "factory" ? await collect.factory?.({ force: params.get("force") === "1" }) : undefined;
    const tag =
      '"' +
      createHash("sha1")
        .update(
          [
            handle.stamp,
            url.pathname + url.search,
            jobs ? [range.from, range.to].join("/") : relative || route === "economics" ? Math.floor(now / 60_000) : "",
            JSON.stringify(settings),
            JSON.stringify(factory) ?? "",
          ].join("\n"),
        )
        .digest("hex")
        .slice(0, 24) +
      '"';
    const headers = { ETag: tag, "Cache-Control": "private, no-cache" };
    if (matchesTag(req.headers["if-none-match"], tag)) return send(304, undefined, headers);
    const respond = (data) =>
      send(200, JSON.stringify(data), { ...headers, "Content-Type": "application/json; charset=utf-8" });
    if (route === "meta")
      return respond({
        ...buildMeta({
          repo: handle.repo,
          tz: tzLabel(tzOffsetMs / 60_000),
          syncedAt: handle.syncedAt,
          warnings: handle.warnings,
          limits: { maxBuckets: MAX_BUCKETS, maxTasksPage: 500, githubRows: 1000 },
        }),
        tzOffsetMs,
        settings,
      });
    const ctx = await handle.load();
    const rows = (source = ctx) => source.enrichedRows ?? enrichRows(source.rows, source.records);
    const step = params.get("step") ?? settings.defaultStep;
    const { from, to } = range;
    if (route === "timings")
      return respond(buildTimings({
        samples: ctx.timingSamples ?? [], warnings: ctx.timingWarnings ?? [], from, to, step, tzOffsetMs,
        includeDistribution: params.get("distribution") === "1", coverage: ctx.jobCoverage, canLoad: ctx.canLoadJobs,
      }));
    if (route === "economics")
      return respond(buildEconomics({
        records: ctx.records, rows: rows(), samples: ctx.samples, ...ctx.economics, from, to, observedNow: now,
      }));
    if (route === "evolution")
      return respond(buildEvolution({ ...evolutionInput(ctx), from, to }));
    if (route === "series")
      return respond(
        buildSeries({
          items: ctx.records,
          samples: ctx.samples,
          prs: ctx.prs,
          runs: ctx.runs,
          sources: ctx.sources,
          from,
          to,
          step,
          tzOffsetMs,
          measures: params.get("measures") ?? "throughput",
          by: params.get("by") || null,
          compare: params.get("compare") ?? "none",
          transform: params.get("transform"),
        }),
      );
    if (route === "flow") {
      const flow = buildFlow({ items: ctx.records, lifecycles: ctx.lifecycles, from, to, step, tzOffsetMs });
      if (params.get("statusSeries") !== "1") return respond(flow);
      const bins = flow.buckets.map(({ start, end }) => ({
        start: new Date(start).toISOString(),
        end: new Date(end).toISOString(),
      }));
      return respond({ ...flow, statusSeries: statusSeries(ctx.records, bins) });
    }
    if (route === "distribution")
      return respond(
        buildDistribution({
          rows: rows(),
          measure: params.get("measure") ?? "cycle",
          from,
          to,
          by: params.get("by") || null,
        }),
      );
    if (route === "events")
      return respond(
        buildEvents({
          rows: rows(),
          items: ctx.records,
          from,
          to,
          ...(params.has("kinds") ? { kinds: params.get("kinds") } : {}),
        }),
      );
    if (route === "tasks")
      return respond(
        buildTasksList({
          rows: rows(),
          attempts: ctx.attempts,
          target: params.get("target") ?? "tasks",
          filters: Object.fromEntries(
            TASK_FILTERS.filter((name) => params.has(name)).map((name) => [name, params.get(name)]),
          ),
          sort: params.get("sort") ?? undefined,
          limit: numeric(params, "limit", 100, { min: 1, max: 500 }),
          cursor: params.get("cursor") ?? undefined,
        }),
      );
    if (detail) {
      const id = decodeURIComponent(detail[1]);
      let source = ctx;
      let row = rows().find((r) => r.id === id);
      if (!row) {
        const item = ctx.recordById ? ctx.recordById.get(id) : ctx.records.find((r) => r.id === id);
        const created = Date.parse(item?.createdAt);
        if (Number.isFinite(created) && created < now) {
          source = await (await collect.v2({ from: created, to: now }, seconds, false, { relative: true, settings })).load();
          row = rows(source).find((r) => r.id === id);
        }
      }
      if (!row) return send(404);
      return respond(buildTaskDetail({ row, verdicts: await source.verdicts() }));
    }
    if (route === "live")
      return respond(
        buildLive({
          rows: rows(),
          staleMinutes: numeric(params, "staleMinutes", settings.staleMinutes, { min: 1, max: 525_600 }),
          now: ctx.now,
        }),
      );
    if (route === "factory")
      return respond(
        buildFactory({
          ...factory,
          records: ctx.records,
          rows: rows(),
          staleMinutes: numeric(params, "staleMinutes", settings.staleMinutes, { min: 1, max: 525_600 }),
          now: ctx.now,
        }),
      );
    const target = Number(params.get("target") ?? settings.slo.ciTarget ?? 99);
    return respond({
      ...buildSlo({
        rows: rows(),
        windowDays: numeric(params, "windowDays", settings.slo.windowDays, { min: 1, max: 90 }),
        target,
        now: range.to,
      }),
      ciWorkflowName: settings.ciWorkflowName,
      ciBranch: settings.ciBranch,
    });
  } catch (error) {
    if (error instanceof RangeError || error instanceof URIError) return send(400);
    throw error;
  }
}
