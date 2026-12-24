import { delimiter, resolve } from "node:path";
import { parseArgs } from "node:util";
import { buildEconomics } from "./economics-v2.mjs";
import { buildEvolution } from "./evolution-v2.mjs";
import { DEFAULT_REPO_SETTINGS } from "./repo-settings.mjs";
import { buildLive, buildSlo, enrichRows, seriesSources } from "./series-v2.mjs";
import { percentiles, round1 } from "./stats.mjs";

const DAY = 86_400_000;

export function repoPaths(args, env, cwd) {
  const { values, positionals } = parseArgs({ args, options: { repos: { type: "string" } }, allowPositionals: true });
  const extra = (values.repos ?? env.VEGA_REPOS ?? "").split(new RegExp("[," + delimiter + "]"));
  return [...new Set([positionals[0] ?? cwd, ...extra.map((path) => path.trim()).filter(Boolean)].map((path) => resolve(cwd, path)))];
}

export function createRepoRegistry(source) {
  const byId = new Map();
  for (const entry of typeof source === "function" ? [source] : source.values()) {
    const { collect = entry, id = collect.id ?? "default", repo = collect.repo ?? "default", root = collect.checkout ?? null } = entry;
    if (!byId.has(id)) byId.set(id, { id, repo, root, collect });
  }
  const entries = [...byId.values()];
  if (!entries.length) throw new RangeError("No repositories");
  const defaultId = entries[0].id;
  return {
    defaultId, entries,
    describe: () => ({ defaultId, repos: entries.map(({ id, repo, root }) => ({ id, repo, root })) }),
    select(params) {
      const ids = params.getAll("repo");
      return ids.length > 1 ? undefined : byId.get(ids[0] || defaultId);
    },
  };
}

const percent = (part, whole) => (whole > 0 ? round1((part * 100) / whole) : null);

function normalizedMetrics({ ctx, sloCtx, from, to, staleMinutes, sloWindowDays, sloTarget, now }) {
  const { records, samples, prs, runs, economics, truncatedFeeds } = ctx;
  const tasks = ctx.evolution?.availability?.tasks === true;
  const reviews = economics?.availability?.samples === true;
  const interventions = economics?.availability?.interventions === true;
  const githubPrs = Array.isArray(prs) && !truncatedFeeds?.prs;
  const githubRuns = Array.isArray(runs) && !truncatedFeeds?.runs;
  const when = (available, compute) => (available ? compute() : null);
  const rowsOf = (source) => source.enrichedRows ?? enrichRows(source.rows, source.records);
  const rows = rowsOf(ctx);
  const { merge, trial } = ctx.sources ?? seriesSources(records, samples, prs, runs);
  const [merges, trials] = [merge, trial].map((events) => events.filter(({ t }) => t >= from && t < to));
  const mergesKnown = githubPrs || (tasks && !truncatedFeeds?.prs);
  const count = (status) => merges.filter(({ ci }) => ci === status).length;
  const live = when(tasks, () => buildLive({ rows, staleMinutes, now: ctx.now }));
  const burnRate = when(githubRuns && mergesKnown && !sloCtx.truncatedFeeds?.runs && !sloCtx.truncatedFeeds?.prs, () =>
    buildSlo({ rows: rowsOf(sloCtx), windowDays: sloWindowDays, target: sloTarget, now: to }).burnRate);
  return {
    availability: { tasks, reviews, interventions, githubPrs, githubRuns },
    metrics: {
      merged: when(mergesKnown, () => merges.length),
      throughputPerDay: when(mergesKnown, () => Number(((merges.length * DAY) / (to - from)).toFixed(3))),
      cycleP50Minutes: when(tasks && mergesKnown, () => round1(percentiles(merges.map(({ cycle }) => cycle)).p50)),
      firstPassPercent: when(reviews, () => percent(trials.filter(({ ok }) => ok).length, trials.length)),
      ciSuccessRatePercent: when(githubRuns && mergesKnown, () => percent(count("success"), count("success") + count("failure"))),
      sloBurnedPercent: burnRate === null ? null : Math.round(burnRate * 100),
      activeWorkItems: live && live.active,
      staleWorkItems: live && (live.active && live.unmeasured === live.active ? null : live.stale),
      humanInterventionRatePercent: when(tasks && interventions, () =>
        buildEconomics({ records, rows, samples, ...economics, from, to, observedNow: now }).interventions.interventionRate),
      shiftLeftRatePercent: when(tasks, () => buildEvolution({ records, availability: { tasks }, from, to }).pyramid.summary.shiftLeftPct),
    },
  };
}

const noData = { rows: [], records: [], samples: [], prs: null, runs: null };

export async function compareRepos(entries, normalization, now) {
  const { from, to, staleMinutes, sloWindowDays, sloTarget } = normalization;
  const repos = await Promise.all(entries.map(async ({ id, repo, collect }) => {
    const settings = (await collect.repoSettings?.get()) ?? DEFAULT_REPO_SETTINGS;
    const load = async (start) => (await collect.v2({ from: start, to }, 60, false, { settings })).load();
    const [ctx, sloCtx] = await Promise.all([load(from), load(to - sloWindowDays * DAY)]).catch(() => [noData, noData]);
    return {
      id, repo,
      nativeSettingsDiffers: settings.staleMinutes !== staleMinutes || settings.slo.windowDays !== sloWindowDays ||
        (settings.slo.ciTarget ?? DEFAULT_REPO_SETTINGS.slo.ciTarget) !== sloTarget,
      ...normalizedMetrics({ ...normalization, ctx, sloCtx, now }),
    };
  }));
  return { normalization, repos };
}
