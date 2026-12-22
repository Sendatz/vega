# Vega Control Plane

Decision · 2026-12-14

Keep the optional dashboard in this repository while the event contract evolves. Ship it independently of the verification CLI. A local dashboard must work without an AI account, a hosted database, Grafana or a change to the repository being observed. Keep generated data outside checkouts. Extract a separate repository when contracts stabilize or independent teams, distribution or hosting require it.

## First useful release

Start the dashboard locally and see real activity without asking an agent. Compare equal windows (24 hours, 7 days, 30 days) in JST. Show the observation time, sources, denominator, missing data and links to evidence. A refresh must pick up new records without a restart. A missing feed must never turn into a reassuring zero. Keep the browser on loopback. Provide the same aggregate information to agents as JSON. Use deterministic local queries for common questions such as “あれからどうなった？” and label their scope. Require no model calls or external transmission of local evidence.

Count merged PRs once by repository and number. Distinguish PR creation, task creation, first gate, merge and production availability. Compare throughput to 100 merges/day, label projections, and show the completed post-merge CI denominator separately from queued runs. First-pass rate uses first attempts in the window. All-attempt pass rate includes retries, failures and stops. Never infer human absence from different reviewer IDs or absence of regression from green CI. Track the fraction of tasks with human intervention, seven- and thirty-day regressions on mature cohorts, recurrence by stable cause ID, cost per successful outcome including failed retries, and time to integration. Mark incomplete cost, intervention, deployment or causal data unavailable.

## Delivery sequence

1. Normalize Vega work, verdict and economics records into read-only metrics. Add Git and optional GitHub PR and CI collectors. Keep source timestamps and errors. Test empty inputs, retries, boundaries, duplicate records and partial data.
2. Deliver Overview, Quality, task evidence, live refresh and a local API. Support repository selection without mixing project data. Start with direct reads. Add SQLite outside repositories when history, incremental sync and query costs justify it. Keep contracts, collectors, metrics, intelligence and UI independently testable.
3. Add Live Factory with Orca worker status, dependencies, queues and blockers. Add Agent Economics with matched difficulty cohorts. Instrument human minutes, model costs and production outcomes.
4. Add Inverted Pyramid and Evolution views. Attribute prevention to design, types, static rules, runtime checks, formal models, review or production. Track recurring corrections, detector backtests, false positives and structural fixes. Compare projects only after normalizing definitions.
5. Extend Ask Vega with opt-in interchangeable models. Answer from cited events via bounded read-only tools. Render validated chart descriptions, save views, and offer CLI equivalents. Detect trends deterministically. Let models investigate hypotheses and draft changes with acceptance tests. Never execute generated code or treat log text as instructions.
6. Gate proposals through existing Trust, ownership, independent review and merge controls. Separate recommendation, approval and explicitly authorized execution. Compare outcomes after rollout and feed lessons back into types and checks. Add optional Prometheus export and opt-in notifications. No messaging, repository writes or automated action from the default viewer.

## Verification

Exercise the real local server and UI against both fixture and live data. Reconcile counts with source records, validate refresh, empty states and narrow layouts, then run the project gate. Report the shipped subset and unmeasured outcomes separately.
