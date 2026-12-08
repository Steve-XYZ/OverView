# Verification and screenshots

Screenshots use the checked-in Playwright fixture. It populates a disposable SQLite database through the same write interfaces as the local collectors. It contains synthetic project and provider evidence for verification. The application has no fixture mode in production.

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

## Checks

- TypeScript, Node tests, and hosted asset build ran against the full workspace. The suite covers migration from a pre-intelligence SQLite database, collector contracts, DORA reconciliation, zero-versus-unavailable semantics, alias redaction, report links, local request isolation, and pagination against 60,000 telemetry records.
- PostgreSQL 16 integration tests ran the actual hosted SQL. They cover the original ledger, the new extension schema, collector revocation, account isolation, and deletion cascades.
- Chromium rendered all eight analytical views at 1440px and 390px widths. Playwright exercised date and project controls, evidence dialogs, saved views, deterministic queries, report downloads, theme selection, and mobile overflow. Automated WCAG A/AA scans ran on the captured views. Accessibility verification covers these automated checks and keyboard actions.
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
