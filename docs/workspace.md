# Engineering workspace

## Start with a hosted account

Sign in, choose **Approve GitHub** and **Approve Linear**, and confirm access with each provider. If you already have activity, open Account to find the same controls. The first collection covers the past 90 days. Daily runs start at 06:00 UTC. Your administrator needs to [enable hosted collection](../README.md#enable-hosted-collection-once-per-deployment) once.

Choose **Weekly recap** on Overview to open a seven-day engineering review. You can inspect the supporting records, copy Markdown or download the report. Nothing is sent automatically.

Check Account for the last successful collection. Short provider outages trigger up to two retries per read. If a run fails, choose **Retry collection** or wait for the next daily run. Disconnecting either service pauses future collection and leaves previously collected records available.

## Install and collect locally

Install Node 24, Git, and pnpm 11. For GitHub data, install and authenticate `gh`. Then run these commands from the OverView checkout.

```sh
pnpm install --frozen-lockfile
pnpm build
node dist/cli.js init --repo ~/src/service --repo ~/src/web
node dist/cli.js sync
node dist/cli.js serve
```

Open `http://127.0.0.1:4317`. Set `identity.githubLogin` and every Git email you use. Run `overview sync --days 365` to backfill a year or set `sync.sinceDays` for unattended runs. Clone full Git history for backfill. Git reads the configured default ref, typically the remote-tracking branch. Refresh the ref when collecting from an idle checkout.

On POSIX systems OverView restricts its SQLite database and existing SQLite sidecars to the owning user when it opens them. Install collector tools on an absolute PATH outside the checkout.

The local server uses loopback by default. Non-loopback binds require `OVERVIEW_LOCAL_ACCESS_TOKEN` with at least 24 characters. Use username `overview` and the environment value as the HTTP Basic password. Put a TLS reverse proxy or private tunnel in front of a non-loopback listener.

macOS users can use `overview collector install --now` to schedule collection with launchd. On Linux and WSL, use cron or a systemd timer to run `node /absolute/path/dist/cli.js collector run --config /absolute/path/overview.config.json`. On Windows use Task Scheduler with the same Node arguments and an absolute configuration path. Keep agent storage and the scheduler on the same side of the WSL boundary or supply explicit file paths. Set secrets in the collector environment or the documented local collector env file.

## Configure sources

Add the relevant entries to `overview.config.json`. A string is an explicit path. A boolean `true` uses the provider’s known default path.

```json
{
  "intelligence": {
    "delivery": true,
    "agents": {
      "codex": true,
      "claude": true,
      "opencode": true,
      "t3": true,
      "gemini": true
    },
    "projects": [
      {
        "id": "web-platform",
        "name": "Web Platform",
        "category": "professional",
        "repositories": ["github:my-org/service", "github:my-org/web"]
      }
    ],
    "publish": []
  }
}
```

- GitHub delivery uses the authenticated CLI for Actions runs, production-marked deployment statuses, releases, issues, milestones, and authored PR lifecycle events. The account needs read access to each enabled endpoint. CI includes reruns started inside the selected history even when the original run predates it. Production deployment evidence uses the first observed success status. Explicit production-deployment, incident, and remediation evidence can be imported when the platform runs outside GitHub.
- Linear uses `LINEAR_API_KEY` locally. With delivery collection enabled it also requests the transition history of assigned issues. Deleted states and inaccessible history can leave gaps.
- Codex reads append-only JSONL under `$CODEX_HOME/sessions` or `~/.codex/sessions`. It extracts usage counters, tool events, approval requests, context windows, and reported subscription quota.
- Claude Code reads JSONL under `$CLAUDE_CONFIG_DIR/projects` or `~/.claude/projects`. It normalizes assistant usage, tool calls and results, skills, user-input requests, and compaction records.
- OpenCode reads `$XDG_DATA_HOME/opencode/opencode.db` or `~/.local/share/opencode/opencode.db` in read-only mode. It supports the `session/message/part` and `session_v2/session_message/session_part` families. The first sync after upgrading from the shared cursor replays the available OpenCode database to recover skipped history. Later syncs track messages and parts separately.
- T3 Code reads `~/.t3/userdata/statev2.sqlite` in read-only mode. It accepts the shared orchestration event store and its V2 predecessor. It uses explicit PR links and provider-turn timings. A T3 turn can be superseded by a recorded native turn from the referenced session when the completion timestamp and observed usage match. A native session with incomplete logs leaves the T3 observation available. Local reconciliation runs on the next T3 sync and the hosted mirror applies the same matching rule.
- Gemini CLI reads current session JSONL under `~/.gemini/tmp`. It projects assistant usage and known tool outcomes. Legacy whole-conversation JSON files and tool-result patches are outside this adapter.
- Set `codebase: true` on each repository to collect Git module churn. With `scc` in the scheduler's PATH, OverView captures per-language code lines and the analyzer's complexity signal from the local checkout. Install Lizard to add function-level cyclomatic complexity maxima and counts of functions at or above 15 per module. The tracked-file inventory reflects the checkout at collection time. A default branch can differ from an uncommitted checkout. The authenticated GitHub CLI can also obtain SPDX package inventory and Dependabot alerts where the repository exposes them.

Provider formats evolve. Sources reports each configured collector’s status. Missing credentials, partial reads, and omitted fields remain visible as coverage gaps or unavailable metrics.

## Import production, codebase, and attribution evidence

`overview evidence import events.jsonl` accepts one JSON object per line. Provide a stable `id`, an existing canonical repository key or `null`, epoch milliseconds `at`, a human-readable `label`, a `null` or HTTPS `url`, and typed `text` and `numbers` objects. An import is validated before it commits. Reimporting an identity updates that record.

```jsonl
{"id":"deploy-811","kind":"deployment","repository":"github:my-org/service","at":1796000400000,"label":"Production rollout","url":null,"text":{"environment":"production","classification":"planned","outcome":"intervention","sha":"a34efd"},"numbers":{"committedAt":1795993200000}}
{"id":"incident-142","kind":"incident","repository":"github:my-org/service","at":1796001000000,"label":"Production regression","url":null,"text":{"deployment":"deploy-811"},"numbers":{"resolvedAt":1796004000000}}
{"id":"deploy-812","kind":"deployment","repository":"github:my-org/service","at":1796004000000,"label":"Remediation deployment","url":null,"text":{"environment":"production","classification":"remediation","outcome":"success"},"numbers":{}}
{"id":"remediation-142","kind":"remediation","repository":"github:my-org/service","at":1796004000000,"label":"Deployment restored service","url":null,"text":{"deployment":"deploy-812","incident":"incident-142"},"numbers":{}}
```

When enriching a GitHub deployment, use the native evidence ID `owner/repo:deployment:<github-id>` displayed in the evidence export. Report `success` when a deployment was observed to require no intervention, `intervention` for an observed production impairment, and `failed-before-release` for an attempt that never reached production. Classification reports whether a change was planned or a remediation.

Use `overview evidence lcov coverage/lcov.info --repository github:my-org/service` to record line coverage. Tests accept `passed`, `failed`, `skipped`, and elapsed `duration` in milliseconds. Import test results, package inventory, vulnerability summaries, or dependency edges from the tools your repository already uses. Attribution uses a known session ID, `text.target` such as `github:my-org/service#81`, and `text.outcome: "verified"` only for an explicit link. A PR must also exist as merged in the ledger to count as delivery.

The authoritative field allowlist is in [evidence.ts](../src/intelligence/evidence.ts). Inspect imported records in Sources → Evidence explorer. Delete a local extension source with `overview evidence delete <source> --confirm`.

## Use the workspace

- Select a period and a repository or project. Saved views retain dates, filters, and routes in the browser. Every metric tile opens the contributing records, and tables, calendar cells, and chart affordances expose related evidence.
- Compare delivery against the previous period. The distribution view exposes observed samples and P50, P75, and P90. DORA requires production evidence. PR merges and workflow completions are tracked independently.
- Select a project from the portfolio table or repository treemap to drill into its activity. Project groups can span repositories. Repository classification follows the project configuration.
- Select an agent session for the execution waterfall and event table. Model comparisons show paired timing and cost sample sizes where available. Session elapsed time can include idle gaps.
- Export reports as Markdown or JSON. The CLI supports `daily`, `weekly`, `monthly`, `project`, `agents`, `performance`, and `annual` reports. Select a year in Year in review to browse its calendar and individual months.
- Reports can resolve common questions directly to metrics. For optional natural-language analysis, install Ollama, disable its cloud features, and set `intelligence.localModel` to a locally installed model tag. OverView checks the model metadata and sends only the question and aggregate metrics to `127.0.0.1:11434`. The deterministic paths use no model.

## Publish a private mirror

Use the existing Vercel and Neon deployment instructions in the main README. Build with `pnpm run build:hosted`. New accounts use GitHub OAuth and create one collector token per machine.

Vercel PR previews open a read-only workspace with a frozen snapshot of public OverView Git, GitHub, and scc evidence. Year in Review starts with the calendar year through the snapshot date. The preview skips GitHub sign-in and needs no Neon connection. The private workspace and account routes require a session. To test private sign-in on a preview, use preview-scoped OAuth credentials, a preview database, a session secret, and an explicit `OVERVIEW_GITHUB_CALLBACK_URL`. Set that URL to the callback registered with GitHub on the same stable preview hostname you use to open OverView.

New repositories added through the CLI use redacted detail by default. Set an optional `alias` per repository to replace its GitHub slug in a publication. Use the same aliases and project IDs on machines that cover overlapping repositories. Set `intelligence.publish` to a subset of `delivery`, `projects`, `agents`, and `codebase` before publishing. Each group is opt-in. Choosing `projects` publishes the configured project names. Use aliases and public-facing project names where necessary.

Extension publications use a fixed field projection. They omit raw prompts, source code, diffs, sensitive arguments, local paths, free-text tool names, and package paths. Agent model and machine identifiers are narrowed or pseudonymized. Removing a group from a collector’s configuration and republishing withdraws that collector’s extension records in the group. Revoking a token removes its extension evidence and collection diagnostics. Legacy base facts remain in the account ledger until corrected or the account is deleted.

Use Account → Delete hosted account to delete the hosted account, published history, and tokens. Remove the local database and configuration separately if you intend to erase them.
