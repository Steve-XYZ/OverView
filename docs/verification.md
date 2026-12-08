# Verification and screenshots

Workspace verification captures 1–9 use the checked-in Playwright fixture and a disposable SQLite database. Captures 10–21 exercise the hosted build with a read-only snapshot of public OverView repository activity. That snapshot is available only on Vercel preview deployments.

| Step | State inspected | Capture |
| --- | --- | --- |
| 1 | Overview, activity trend, calendar, and hourly activity | [Overview](screenshots/01-overview.jpg) |
| 2 | Delivery, lifecycle distributions, cumulative flow, and DORA | [Delivery](screenshots/02-delivery.jpg) |
| 3 | Portfolio, repository treemap, project stream, and delivery links | [Portfolio](screenshots/03-portfolio.jpg) |
| 4 | Agent session waterfall, trace records, and model comparisons | [AI agents](screenshots/04-agents.jpg) |
| 5 | Codebase hotspots, language inventory, dependency graph, and test evidence | [Codebase](screenshots/05-codebase.jpg) |
| 6 | Deterministic report generation, querying, and export | [Reports](screenshots/06-reports.jpg) |
| 7 | Annual activity and month drill-down | [Year in review](screenshots/07-wrapped.jpg) |
| 8 | Collection coverage and evidence explorer | [Sources](screenshots/08-sources.jpg) |
| 9 | Mobile layout and light theme | [Mobile](screenshots/09-mobile-light.jpg) |
| 10 | Hosted sign-in with the public preview available | [Hosted sign-in](screenshots/10-hosted-sign-in.jpg) |
| 11 | Mobile hosted sign-in | [Mobile sign-in](screenshots/11-hosted-sign-in-mobile.jpg) |
| 12 | Vercel preview workspace with public repository evidence | [Public preview](screenshots/12-public-preview.jpg) |
| 13 | Public source provenance and coverage with a custom date range | [Sources on desktop](screenshots/13-public-sources.jpg) |
| 14 | Active navigation, date controls, and coverage on a narrow screen | [Sources on mobile](screenshots/14-public-sources-mobile.jpg) |
| 15 | Source and coverage statuses in the light theme | [Sources in light theme](screenshots/15-public-sources-light.jpg) |
| 16 | Shared filter columns in a two-row toolbar | [Sources on a laptop](screenshots/16-public-sources-laptop.jpg) |
| 17 | Report toolbar, evidence metrics, and Markdown disclosure | [Report builder on desktop](screenshots/17-public-report.jpg) |
| 18 | Report buttons and metric comparisons on a phone | [Report builder on mobile](screenshots/18-public-report-mobile.jpg) |
| 19 | Monthly impact report in the light theme | [Report builder in light theme](screenshots/19-public-report-light.jpg) |
| 20 | Shared annual heading, year selector, export, and headline metrics | [Year in review on desktop](screenshots/20-public-annual.jpg) |
| 21 | Aligned year controls and two-column totals | [Year in review on mobile](screenshots/21-public-annual-mobile.jpg) |

## Workspace layout review

Full-page captures covered the public workspace in both themes at desktop, laptop, and phone widths. The populated local fixture also exercised states that the public GitHub snapshot lacks, including agent traces, multi-project comparisons, and imported architecture evidence.

| View | What the review checked |
| --- | --- |
| Overview | Metric values share baselines. The calendar opens at the recent end of long ranges and distinguishes gaps in coverage. |
| Delivery | The cycle and flow charts align at laptop and desktop widths. The lifecycle and DORA comparisons reflow on narrow panels. |
| Portfolio | A single repository shows its activity breakdown once. Multiple repositories retain the interactive treemap and comparison. |
| Agents | The preview explains the absence of telemetry in one state. The local fixture exercises the trace, usage comparison, and session evidence. |
| Codebase | Treemap labels stay legible in both themes. The initial hotspot table shows 12 modules and the remainder can be expanded in place. |
| Reports | The toolbar maintains control alignment and the comparison table reflows when it runs out of width. |
| Year in review | The year and export controls align with the totals below. Monthly values remain accessible through the disclosure and drill into their original date range. |
| Sources | The coverage filters stay within the panel. The evidence list scrolls beneath fixed headings and keeps pagination and CSV export reachable. |

## Checks

- TypeScript, Node tests, and hosted asset build ran against the full workspace. The suite covers migration from a pre-intelligence SQLite database, collector contracts, DORA reconciliation, zero-versus-unavailable semantics, alias redaction, report links, local request isolation, and pagination against 60,000 telemetry records.
- PostgreSQL 16 integration tests ran the actual hosted SQL. They cover the original ledger, the new extension schema, collector revocation, account isolation, and deletion cascades.
- Chromium rendered all eight analytical views at 1440px, 1024px, 390px, and 320px widths. Playwright checked document overflow and chart bounds after resizing. It also exercised date and project controls, evidence dialogs, saved views, deterministic queries, report downloads, and theme selection. Accessibility verification covers automated WCAG A/AA checks and keyboard actions.
- The public Sources view was checked at seven widths from 320px to 1728px. The browser test checks control height, alignment when the toolbar wraps, keyboard focus after date submission, and filtering the coverage records by status.
- The public Report builder was checked at eight widths from 320px to 2048px. Playwright checks toolbar and metric alignment, mobile reflow, metric drill-down, focus when changing reports, clipboard copying, and both export formats. The report also passes automated WCAG A/AA checks on mobile in dark mode and on desktop in light mode.
- Annual review tests cover alignment across six widths, Markdown export, focus retention after changing the year, and month drill-down. Missing issue coverage stays unavailable in the monthly table.
- Merge-readiness regressions cover OpenCode cursor upgrade and replay, T3 reconciliation in local and hosted results, UTC-day churn refreshes, older GitHub workflow reruns and deployment successes, empty SPDX snapshots, executable shims, and annual navigation after the preview date.
- Follow-up regressions cover overlapping coverage updates, expired churn buckets, same-day dependency history, empty advisory snapshots, script shims, repository-scoped drill-downs, and disabled evidence actions during filter changes.
- Visual inspection identified canvas overflow during resize, an ambiguous field label, a transient mobile navigation state, and low-contrast treemap labels. These issues were fixed and the captures were rerun.
- Independent static reviews covered publication, account isolation, collector boundaries, and browser rendering. Findings led to alias and reporting redaction, Host and origin checks, private SQLite defaults, bounded log reading, collector revocation locking, and verification that Ollama metadata identifies a local model. The package audit reported no known vulnerabilities after the dependency resolutions were updated.
- Live collection against the public OverView repository returned Git history, PRs, reviews, and 32 completed GitHub Actions attempts. Local source inventory was exercised with scc and Lizard. Linear transitions, coding-agent formats, incident data, and the Ollama request boundary were exercised with contract fixtures. PostgreSQL validated Neon SQL without a live Neon account.
- Native Windows and macOS collection and the production OAuth deployment require verification on those environments.

## Reproduce

```sh
pnpm install --frozen-lockfile
pnpm run check
pnpm run build:hosted
pnpm audit
pnpm exec playwright install chromium
OVERVIEW_SCREENSHOTS_DIR=docs/screenshots pnpm run test:browser
OVERVIEW_TEST_DATABASE_URL=postgresql://localhost/overview_test pnpm run test:postgres
```

The PostgreSQL command requires a disposable database and `psql` in PATH. Set `OVERVIEW_CHROMIUM_PATH` to use a compatible installed Chromium. The test suite creates its own schema. No production services are required.
