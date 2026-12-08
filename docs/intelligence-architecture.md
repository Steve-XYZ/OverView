# Architecture and metric catalog

## Collection and query path

1. Git, GitHub, and Linear still populate the original normalized SQLite ledger. Provider adapters add typed records to the indexed intelligence event table. Source identity, kind, and source ID form its primary key.
2. Source coverage records carry the inclusion boundary, latest observation time, and result. SQLite migrations run under a write lock and preserve previous rows. Provider logs are confined to the collector. The persisted extension contains typed counts, timestamps, safe provenance, and scope references.
3. Both local and hosted requests query their ledger and call `buildAnalytics`. The engine takes a civil-day range, previous range, project and repository scope, and optional agent dimensions. Analytics filter by the event appropriate to each cohort. Drill-down uses the same cohort and returns 40 records per page.
4. The optional version-2 publication envelope extension is strict and content-addressed. Legacy v2 envelopes remain valid. The hosted publication transaction revalidates the collector token, updates base records, and replaces that collector’s extension data. Accounts are isolated by the authenticated user ID. When multiple collectors publish the same evidence identity, the latest publication provides its fields.
5. The browser uses the existing TypeScript, HTML, and CSS approach. A modular ECharts bundle handles dense charting, zooming, heatmaps, graphs, and tooltips. Native DOM controls and tables preserve keyboard access and independent data inspection. React, Vite, and shadcn/ui were evaluated for component reuse. The workspace needs one bundle and shares both deployment targets, so the overhaul retained static output and adopted esbuild for chart dependencies. Tables use semantic markup and server-side evidence pages.

## Metric definitions

The in-product Metric catalog exposes the definitions in [analytics.ts](../src/intelligence/analytics.ts). The source enum, allowed fields, units, and publication groups are defined in [evidence.ts](../src/intelligence/evidence.ts) and [redaction.ts](../src/intelligence/redaction.ts).

| Cohort | Definition |
| --- | --- |
| Engineering activity | Distinct authored non-merge SHAs from tracked Git history, viewer-authored PR merges, viewer review submissions, and recorded completion of assigned Linear issues. Calendar and hour-of-week use the configured collection time zone. |
| PR lifecycle | Time from creation to merge for merged PRs. First review measures ready-to-review or creation-to-review when the PR opened ready. Review rounds count distinct reviewed head SHAs. WIP and backlog age use open intervals reconstructed from available lifecycle timestamps. |
| Issue lifecycle | Creation to recorded completion from Linear or GitHub. Linear active cycle uses the first observed transition to Started. Reopened issues require explicit source transitions. |
| CI | Completed workflow attempts. Failure rate includes explicit failures or timeouts against definitive successes and failures. Queue time uses creation to recorded first-attempt start. CI duration requires both a start and a trusted end. |
| DORA deployment frequency | Confirmed production changes divided by selected calendar days. Attempts that fail before reaching production are excluded. |
| DORA change lead time | Elapsed time from Git commit to first observed production deployment for a repository and SHA. Requires a linked commit timestamp. |
| DORA failed deployment recovery time | Median time from recorded impairment to recovery for resolved incidents linked to production changes. The incident start falls in the selected period. |
| DORA change fail rate | Production changes confirmed to require intervention divided by production changes with an explicitly classified outcome or linked incident. |
| DORA deployment rework rate | Explicit remediation deployments divided by production changes with a known planned or remediation classification. |
| Agent usage | Provider-reported input, output, cached input, and reasoning, with unsupported channels unavailable. Codex cumulative counters become increments. Observed billed USD and API-equivalent estimates are separate. |
| Agent comparison | Cost and latency frontier uses both observations from the same response and requires at least five paired observations for the frontier. Harness and model results report cohort sizes and outcomes with explicit attribution. Multiple models can contribute to a session and tasks can differ. |
| Cost per linked outcome | Estimated USD from all observed responses in the selected scope divided by distinct explicitly linked PR merges. The ratio requires a cost observation for every observed response. |
| Codebase | Churn counts added plus deleted lines after exclusions in attributed commits. Module churn uses Git numstat over the default branch. Language inventories and test coverage use latest timestamped snapshots. Test reliability divides passed executions by passed plus failed executions. |

Percentiles use linear interpolation over sorted observed samples. Partial scope is disclosed through coverage. A count with evidence can be lower than the true total. An unknown value is null. Comparison windows have equal civil-day counts and match elapsed local time when the current day is partial. Publication boundaries are enforced when reading hosted base records.

## Known coverage and operating limits

- Hosted publication uses bounded compression above the 3.5 MB wire limit. The compressed wrapper must still fit that limit, and decompressed JSON is capped at 28 MB. Histories beyond those limits need smaller publication windows or multiple repository-scoped collectors.
- GitHub Actions CI duration uses the job span when every non-skipped job has both timestamps. It remains unavailable for attempts without complete job metadata. The collector widens the creation-time search for reruns and filters the results by attempt time. Reopen intervals can be partial, and REST search caps and missing permissions can limit backfill.
- Production status metadata varies by provider. GitHub deployment success confirms a production event only when the production environment flag is set. Incidents, remediation, other CI systems, and deployment classification need explicit imports.
- Agent tracking covers supported stored fields. Provider charges, subscription limits, native link identifiers, tool retries, human approvals, and complete parent/child relationships are unavailable on some harnesses. Platform support is strongest where providers expose their own local logs. There is no cross-provider task-equivalence scoring.
- The codebase complexity view shows the branch/control-structure signal emitted by scc. Supported Lizard languages also report maximum function cyclomatic complexity and the count of functions at or above 15. GitHub SPDX and Dependabot supply package topology and open alerts where authorized. Source-level dependency graphs for other build systems use imported edges. Individual cross-run flaky-test attribution is outside this implementation. Bring coverage, scanner, dependency, and test artifacts from your build tools.
- Git records original author and committer times. SHA-based identity collapses overlapping collectors, while a rebase can legitimately introduce new SHAs. The original ledger reconciles removed commits inside each collector’s backfill coverage. Source review visibility is personal and access-scoped.
- Live Neon, Linear history, private agent histories, native incident systems, and Ollama model inference need configured services or credentials. Contract and database tests exercise the integration paths. Local snapshots and evidence dates only reflect history that was collected or imported.

## Product references

Macroscope Status groups commit-grounded output by project and provides weekly digests and delivery visibility. Its review statistics and release notes informed the evidence and report entry points. OverView uses the source ledger and coverage to disclose its analytical limits. Linear informed compact navigation, GitHub Insights informed calendar and repository context, and Grafana and Vercel Analytics informed visual query patterns and drill-down. [Macroscope Status](https://macroscope.com/engineering-status) · [Macroscope review metrics API](https://macroscope.com/content/code-review-metrics-api) · [Macroscope release notes](https://macroscope.com/automated-release-notes) · [DORA metric guide](https://dora.dev/guides/dora-metrics/)
