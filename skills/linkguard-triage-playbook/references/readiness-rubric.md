# LinkGuard AI-Readiness & Blast-Radius Rubric

This reference documents the exact deterministic scoring rules implemented in `src/engine/graph-analyzer.mjs` and `src/engine/twg-context.mjs`.

## 1. AI / Rovo Readiness Score (`0–100`)

The readiness score sums 7 weighted components whose weights total `100`. For each component:

```text
subscore = 100 * (1 - min(1, affected_rate / zeroAt))
points   = (weight * subscore) / 100
score    = clamp(round(sum(points)), 0, 100)
```

| Component | Key | Weight | Denominator | `zeroAt` Rate |
|---|---|---:|---|---:|
| Broken internal links | `brokenLinks` | 25 | Checked internal links | `20%` (`0.20`) |
| Stale pages | `stalePages` | 25 | Total pages | `50%` (`0.50`) |
| Orphan pages | `orphanPages` | 15 | Total pages | `30%` (`0.30`) |
| Broken anchors | `brokenAnchors` | 10 | Checked anchor links | `20%` (`0.20`) |
| Duplicate titles | `duplicateTitles` | 10 | Total pages (pages in duplicate groups) | `15%` (`0.15`) |
| Unsafe links | `unsafeLinks` | 10 | Total links | `2%` (`0.02`) |
| Dead-end pages | `deadEnds` | 5 | Total pages | `30%` (`0.30`) |

### Score Bands
- **`80–100` (`Ready`):** Clean internal link graph and fresh pages suitable for Rovo retrieval.
- **`50–79` (`Needs work`):** Material broken links or staleness degrading AI search precision.
- **`0–49` (`At risk`):** Severe link decay, unsafe links, or widespread stale content.

## 2. Finding Severity Rules

| Finding Type | Base Severity | Escalation / Notes |
|---|---|---|
| `broken-link` | `high` | Unresolved page, missing space (on complete site), or redirect cycle |
| `unsafe-link` | `high` | Non-http(s)/mailto schemes (e.g., `javascript:`, `data:`) |
| `redirect-cycle` | `high` | Cycle detected across stub redirect pages |
| `duplicate-title` | `high` (same space) / `low` (cross-space) | Case-insensitive NFC collision within one space is `high` |
| `broken-anchor` | `medium` | Missing heading, anchor macro, or `id` target |
| `orphan-page` | `medium` | Zero inbound links from other pages (space homepages excluded) |
| `stale-page` | `low` (`> staleDays` and `< 365d`) / `medium` (`>= 365d`) | **Escalated +1 step** (`low -> medium`, `medium -> high`) when page labels are present in the payload and include a critical label: `runbook`, `policy`, `security`, `compliance` (base staleness severity applies if the REST v2 response omits labels) |
| `dead-end-page` | `low` | Zero outbound internal page links |
| `unverified-link` | `low` | Target lies outside scan coverage or viewer permissions |

## 3. Context Blast Radius Ranking

Implemented in `src/engine/twg-context.mjs` (`computeContextBlastRadius`):

- **Base defect weight:**
  - `brokenLinks * 15`
  - `unsafeLinks * 18`
  - `redirectCycles * 15`
  - `brokenAnchors * 8`
  - `stale` page: `high = 20`, `medium = 12`, `low = 6`
  - `orphan`: `+5`, `duplicate`: `+6`
- **Connectivity multiplier:**
  - `multiplier = 1 + min(3, inboundLinks * 0.25 + twgLinkedPages * 0.35)`
- **Owner-gap urgency bonus:**
  - If `baseDefectWeight > 0` and Teamwork Graph resolves zero owners, add `+10` so unowned defective pages are triaged first.
- **Final score:** `Math.round(baseDefectWeight * multiplier + ownerGapBonus)` (returns `0` when `baseDefectWeight === 0`).
- **Fail-closed `twgStatus`:** `'ok'` (entities returned), `'query-error'` (GraphQL validation or execution error returned with zero entities), `'empty-or-scope-ungranted'` (queries succeeded with empty result or ungranted scope), or `'unavailable'` (client absent, network/gateway error, or timeout).
