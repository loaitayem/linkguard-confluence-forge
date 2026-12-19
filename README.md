# LinkGuard & Stale-Doc Audit for Confluence (`v1.1.0`)

A pure Atlassian Forge app for Confluence Cloud (`Codegeist 2026` & `Runs on Atlassian` ready). It finds broken internal links, broken anchors, orphan pages, stale pages, and duplicate titles; scores AI/Rovo readiness; attributes high-risk docs with **Teamwork Graph Curated Queries**; ships **LinkGuard Steward** (`rovo:agent` + `rovo:skill` + 4 read-only `action` handlers) and **LinkGuard MCP** (`rovo:mcp`); and plans bulk link repairs as a reviewable dry run with a SHA-256 rollback manifest.

**Zero egress & zero paid Forge runtime features.** The app declares no `external.fetch` permission, no `remotes`, no `services:` containers, no `@forge/llm` usage, and no write/delete/admin scopes. Every byte stays inside Atlassian Cloud.

## What is in the box

| Path | Purpose |
|---|---|
| `manifest.yml` | Unlicensed Forge manifest (`Distribution: Sharing` ready): Confluence UI Kit 2 (`spacePage`, `globalPage`, `contentBylineItem`), `scheduledTrigger`, `rovo:agent` (`linkguard-steward`), `rovo:skill` (`linkguard-triage-playbook`), `rovo:mcp` (`linkguard-mcp`), 4 read-only `action` modules, `app.rovo` metadata, `nodejs22.x` |
| `manifest.marketplace.yml.example` | Paid Atlassian Marketplace variant enabling `app.licensing.enabled: true` and `scheduledTrigger.filter.appIsLicensed: true` for a separate Marketplace app ID |
| `skills/linkguard-triage-playbook/SKILL.md` | Rovo Agent skill playbook and deterministic 4-step triage workflow |
| `skills/linkguard-triage-playbook/references/readiness-rubric.md` | Exact 7-component readiness scoring weights, severity escalations, and blast-radius formula |
| `docs/mcp-client-skill.md` | Open-source MIT MCP client skill & configuration guide for `https://mcp.atlassian.com/forge/<appId>` |
| `package.json` | Declares `@forge/api`, `@forge/bridge`, `@forge/react`, `@forge/resolver`, and `react` (needed only to deploy) |
| `src/index.js` | Dual-mode `requireLicense()`, UI resolvers (`scanSpace`, `scanSite`, `getPageHealth`, `getPageTeamworkContext`, `planBulkRewrite`, `exportReport`, `getExportPage`, `getRollbackPage`), weekly `runScheduledAudit`, and 4 Rovo/MCP `action` handlers (`rovoAuditSpace`, `rovoInspectPage`, `rovoPlanLinkFix`, `rovoFindStaleOwners`) |
| `src/frontend/index.jsx` | UI Kit 2 screen: 5 tabs (`Score`, `Findings`, `Bulk link rewrite`, `Export`, `Rovo & MCP`) + `PageHealth` byline with Teamwork Graph attribution and feature-detected `rovo.open` launcher |
| `src/frontend/view-model.mjs` | Pure view logic (KPI cards, filters, form validation, Teamwork Graph & Rovo helpers) |
| `src/engine/xhtml-parser.mjs` | Confluence storage-format link and anchor extractor (entities, CDATA, macros, malformed markup) |
| `src/engine/graph-analyzer.mjs` | Multi-space link graph and transparent 0–100 AI/Rovo readiness score |
| `src/engine/twg-context.mjs` | Teamwork Graph Curated-Query engine (`confluencePageOwners`, `confluencePageContributors`, `confluencePageCreator`, `confluencePageLinkedConfluencePages`, `atlassianTeamsBySpace`) and deterministic Context Blast Radius ranking |
| `src/engine/rewrite-planner.mjs` | Deterministic bulk rewrite planner (`renameTitle`, `moveSpace`, `replaceUrlPrefix`), unified diffs, SHA-256 rollback manifest |
| `src/engine/report-exporter.mjs` | RFC 4180 CSV with spreadsheet formula-marker neutralization, Markdown, deterministic JSON |
| `demo/index.html` | Offline interactive 5-tab dashboard running the real engine + synthetic Teamwork Graph & Rovo triage preview on a sample 3-space, 30-page site |
| `test/*.test.mjs` | Automated unit, contract, mutation-killer, and headless Chrome browser tests |

The demo can also read one real space: the visitor gives the address of a page, opens the Confluence REST address the demo builds, saves the answer and chooses the file (`demo/space-import.mjs`). The demo itself requests nothing from Confluence.

All five engine modules have **no npm dependencies** and run unchanged on Node 22 and in a browser.

## Architecture

```text
Confluence REST v2 (read-only)  --+--> src/index.js (resolvers + 4 Rovo/MCP actions) --> Forge app storage (<240 KB chunks)
Teamwork Graph Curated Queries  --+          |
                                             +--> engine: parse -> graph -> twg-context -> plan -> export
                                             +--> UI Kit 2 (5-tab Audit + PageHealth byline + rovo.open)
                                             +--> Rovo Agent (`linkguard-steward`) + Rovo Skill + Rovo MCP
```

* **Pagination & budget:** Scans follow `_links.next` or REST v2 `Link` headers, honor `Retry-After` on HTTP 429/503 within a 20-second interactive budget (24-second scheduled budget), and cover up to 50 eligible spaces and 5,000 current pages. Personal spaces are excluded.
* **Atomic chunked storage:** Reports publish immutable, SHA-256-verified chunks (`<= 240,000` bytes each) using generation-scoped keys.
* **Zero write scopes:** Bulk rewrites are strictly dry runs producing unified diffs and a SHA-256 rollback manifest.
* **Lazy Forge adapters:** `@forge/api` and `@forge/resolver` load lazily so offline tests run with zero `node_modules`.

## Security overview

* **Read-only scopes (8 total):** `read:page:confluence`, `read:space:confluence`, `read:content-details:confluence`, `storage:app`, `read:graph:page:confluence`, `read:graph:space:confluence`, `read:graph:user:atlassian`, `read:graph:team:atlassian`.
* **No outbound egress or paid LLM/Container tiers:** Automated tests fail the build if `external.fetch`, `remotes`, `services:`, `@forge/llm`, `fetch()`, or write scopes appear anywhere.
* **Strict caller identity in Rovo & MCP actions:** All 4 `action` handlers (`actionVerb: GET`) derive caller identity strictly from Forge `context.accountId`, reject spoofed identity inputs in LLM payloads (`accountId`, `caller`, `userId`, `impersonate`, `license`), and cap serialized JSON output strictly under `100 KB`.
* **Fail-closed Teamwork Graph degradation:** Missing scopes, empty responses, GraphQL schema/validation errors, or gateway timeouts degrade cleanly to `twgStatus: "empty-or-scope-ungranted"`, `"query-error"`, or `"unavailable"` without crashing the app, and surface the first diagnostic warning in the UI.
* **Dual-mode licensing (`requireLicense`):** When `context.license` is present, `context.license.active === true` is strictly enforced. When absent in `PRODUCTION`, the app runs in `'community'` mode to support unlicensed `Distribution: Sharing` installations unless `LINKGUARD_REQUIRE_LICENSE=true` is set.

## Try it locally (no install, no account)

Requires Node 22 or newer. Nothing here needs `npm install`.

```sh
node --test test/*.test.mjs          # all unit, contract, mutation-killer & Chrome browser tests
node scripts/serve-demo.mjs 8765     # open http://127.0.0.1:8765/demo/index.html
```

## Deploy for Codegeist 2026 (`Distribution: Sharing`, `$0`)

You need a free Atlassian Developer account and Node 22 or newer. No credit card is required when staying inside Forge's free allowance and avoiding Forge LLMs / Containers.

```sh
npm install -g @forge/cli@latest
forge login                          # paste an Atlassian API token from id.atlassian.com/manage/api-tokens
forge site provision                 # provisions a free 90-day Confluence + Rovo Enterprise demo site
cd forge-linkguard
npm install                          # fetches the @forge packages and react required by the Forge bundler
forge register                       # replaces the placeholder app.id in manifest.yml
forge lint                           # Step 1: validate manifest.yml, app.rovo, rovo:agent, rovo:skill, rovo:mcp
forge deploy -e production           # builds and deploys the unlicensed Sharing build
forge install --demo-site -e production  # installs the production build on your Confluence + Rovo demo site
```

> **Step 1 `forge lint` note (`app.rovo`):** Atlassian requires `app.rovo` for `rovo:skill` / `rovo:mcp` apps starting January 5, 2027, so `manifest.yml` includes it by default. If your installed `@forge/cli` rejects `app.rovo` as an unexpected property, first test `npm install -g @forge/cli@next` and re-run `forge lint`. If it is still rejected, temporarily comment out the `app.rovo` block (`manifest.yml` lines 174–182) for the December deploy and restore it after January 5, 2027 — do **not** drop `rovo:skill` or `rovo:mcp`.
>
> **2-minute Teamwork Graph live-type check:** Before recording the demo, open the [Teamwork Graph Query Builder](https://teamwork-graph.atlassian.com/query-builder) against your demo site (or fetch `GET https://<site>.atlassian.net/gateway/api/graphql/twg/schema`) to confirm the concrete inline-fragment types (`AtlassianAccountUser`, `ConfluencePage`, `TeamV2`) used in `src/engine/twg-context.mjs`. Any GraphQL schema mismatch is surfaced directly as `twgStatus: "query-error"` with its error message in the Page Health byline and Rovo & MCP tab.

1. In Atlassian Developer Console (`My Apps -> LinkGuard -> Distribution`), switch distribution to **Sharing** to generate your judge installation link.
2. On your demo site (**Atlassian Administration -> Apps -> Sites -> Connected apps -> LinkGuard**), enable **Rovo MCP** tools to test `https://mcp.atlassian.com/forge/<appId>`.
3. Open **Apps -> LinkGuard Site Audit**, any space's **LinkGuard** page, a page's **Page health** byline, or **Rovo Chat -> LinkGuard Steward**.

## Paid Atlassian Marketplace deployment (separate App ID)

Never enable `app.licensing` on the same Forge App ID used for `Distribution: Sharing` installation links. For a paid Marketplace listing:
1. Copy `forge-linkguard/` to a separate folder and replace `manifest.yml` with `manifest.marketplace.yml.example`.
2. Run `forge register` to allocate a separate Marketplace App ID, set the environment variable via `forge variables set LINKGUARD_REQUIRE_LICENSE true -e production`, and run `forge deploy -e production`.
3. Follow `MARKETPLACE-LISTING.md` to submit to the Atlassian Marketplace Partner portal.

## License

MIT, see `LICENSE`.
