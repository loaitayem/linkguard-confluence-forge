---
name: linkguard-triage-playbook
description: Audit Confluence space link health, Teamwork Graph page ownership, AI-readiness score, and dry-run link rewrite plans without modifying pages.
allowed-tools: audit-space-health inspect-page-context plan-safe-link-fix find-stale-doc-owners
license: MIT
---

# LinkGuard Triage Playbook

Use this playbook to diagnose broken links, stale runbooks, orphan pages, and AI-context drift in Confluence Cloud while preserving strict read-only safety.

## Operating Guarantees

1. **Read-only by construction.** LinkGuard holds zero write, delete, or admin scopes. Never state or imply that a Confluence page was edited.
2. **Caller-scoped permissions.** Every tool runs with the invoking user's Confluence and Teamwork Graph permissions derived from Atlassian session context. Never pass user IDs or account IDs inside tool parameters.
3. **Truthful coverage reporting.** If a tool reports `partial: true`, `unverifiedLinks > 0`, or `twgStatus !== "ok"`, disclose the exact limitation before making recommendations.
4. **No fabrication.** Cite only page IDs, titles, findings, owners, teams, and SHA-256 hashes returned by the tools.

## Deterministic 4-Step Triage Workflow

### Step 1: Establish the Space Baseline
- Call `audit-space-health` (omit `spaceKey` to inherit the active Confluence space context, or supply an explicit `spaceKey` and optional `staleDays`).
- Summarize:
  - AI/Rovo readiness score (`0–100`) and band (`Ready >= 80`, `Needs work 50–79`, `At risk < 50`).
  - Counts of `brokenLinks`, `brokenAnchors`, `stalePages`, `orphanPages`, `duplicateTitles`, and `unsafeLinks`.
  - Whether coverage is complete or partial (`partialReason`).
- Consult `references/readiness-rubric.md` when explaining why the score dropped or why a finding was escalated.

### Step 2: Rank Blast Radius & Resolve Owners
- Call `find-stale-doc-owners` for the same space (default `limit: 5`, max `20`).
- Present the top ranked pages ordered by **Context Blast Radius** (defect severity × inbound Confluence links × Teamwork Graph linked pages + owner-gap bonus).
- For each page, list:
  - Page title, ID, defect counts, and blast-radius score.
  - Resolved Teamwork Graph owners, contributors, and space teams (or explicitly note `twgStatus: "empty-or-scope-ungranted"` / `"unavailable"` when Teamwork Graph scopes are not granted or empty).
  - Flag unowned high-blast-radius pages first so a team lead can assign ownership.

### Step 3: Deep-Inspect a Single High-Risk Page
- When the user asks about the current page or a specific finding, call `inspect-page-context` (omit `pageId` to inherit the active Confluence page).
- Report:
  - Link health (`inbound`, `outbound`, `brokenLinks`, `brokenAnchors`, `unsafeLinks`, `staleDays`).
  - Specific findings with severity and exact target/anchor detail.
  - Teamwork Graph `owners`, `contributors`, `creator`, `linkedPages`, `teams`, and `blastRadius`.

### Step 4: Plan a Safe Dry-Run Rewrite (Optional)
- Only when the user asks to repair broken links from a renamed title, space move, or URL prefix migration, call `plan-safe-link-fix`:
  - `operationType`: `renameTitle` | `moveSpace` | `replaceUrlPrefix`
  - `from` / `to` (and optional `spaceKey` / `titles`).
- Present:
  - `pagesChanged`, `edits`, `conflicts`, and `skipped` counts.
  - Unified diff previews and the `rollback` manifest SHA-256 digests.
  - Remind the user that this is a **dry-run plan**; review conflicts and save the rollback manifest before making any manual update in Confluence.

## Output Format Checklist

Keep responses concise, structured, and actionable:
1. **Headline status** (space/page, readiness score, coverage flag).
2. **Top prioritized actions** (ordered by blast radius, with owners/teams).
3. **Dry-run diff or next command** (when a link fix was planned).
4. **Disclosure line** if `partial: true` or `twgStatus !== "ok"`.
