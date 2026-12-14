# Marketplace listing: LinkGuard & Stale-Doc Audit for Confluence

Items in [square brackets] must be filled in by the publisher before submission.

## Name and tagline

**LinkGuard & Stale-Doc Audit for Confluence**
Find broken links, dead anchors, orphan pages and stale docs, and fix them safely. Runs entirely on Atlassian.

## Summary (short description)

Audit visible Confluence pages for link issues, broken anchors, orphans, stale content and duplicate titles.
Get a transparent 0 to 100 AI readiness score, export reports, and plan bulk link repairs as a dry run with a
rollback manifest. Processing and storage stay on Atlassian.

A site scan covers up to 50 eligible spaces and 5,000 current pages, subject to the execution budget.
Space scans cover up to 5,000 current pages. Personal spaces are excluded. Partial scans report their coverage.

## Description

Wikis rot quietly. Pages get renamed, spaces get reorganized, runbooks go a year without a review, and the links
between them break without anyone noticing. Your search, your new hires and your AI assistant (Rovo) all trip over
the same problems.

LinkGuard reads your Confluence content and shows you, in one dashboard:

* **Internal link checks** flag issues in covered content. A target missing from the visible scan is unverified when its existence cannot be determined.
* **Broken anchors**: links to a heading or anchor macro that is no longer on the target page.
* **Orphan pages**: pages nothing links to (the space home page is excluded).
* **Stale pages**: pages untouched for more than the selected number of days (180 by default).
* **Duplicate and case-colliding titles**, **dead ends** and **unsafe link schemes**.
* **AI readiness score (0 to 100)**: a transparent weighted score. Every component, weight and subscore is shown, so
  you know exactly what to fix to improve it.

**Fix with confidence.** Plan a bulk rename, space move or URL-prefix change as a dry run. You get a diff preview, conflict details and a complete rollback manifest with SHA-256 digests for byte-level verification. LinkGuard itself never edits a page.

**Report anywhere.** Export findings as CSV, Markdown or JSON, with numbered file pages for larger results.
A trend line shows your complete site scans over comparable coverage and staleness thresholds. The licensed
weekly audit keeps an installation snapshot in Forge storage.

### Where it shows up

* A **LinkGuard** page in eligible spaces
* A site-wide **LinkGuard Site Audit** page
* A **Page health** item in each page's byline

## Pricing

| Tier | Price |
|---|---|
| Free | Up to 10 users |
| Paid | $1.50 per user per month, billed through Atlassian, free 30-day trial |

## Security and privacy FAQ

**Does any data leave Atlassian?** No. The app declares no external network permission and has no remote backend.
It is built to qualify for the *Runs on Atlassian* program. All processing happens inside Forge, and results are
stored in Forge app storage. Users can copy authorized reports to their own files.

**What permissions does it need?** `read:page:confluence`, `read:space:confluence`, `read:content-details:confluence`
and `storage:app`. Confluence access is read-only. Interactive results and saved files are limited to content
the requesting viewer can access.

**Can it change my pages?** No. It has no write scopes. Bulk rewrites are dry runs for an administrator to review.

**Does it use my content to train AI models?** No. It calls no AI service and sends nothing anywhere.

**Is the code auditable?** Yes. The engine modules have zero third-party dependencies, and the source is MIT licensed.

**What does it store?** Audit snapshots, short readiness histories, and temporary paged exports and rollback
manifests in your installation's Forge storage. Artifact retrieval expires after 20 minutes. On uninstall,
the app loses access. Atlassian retains Forge-hosted storage for 28 days from the original uninstall.
Eligible recovery requests must be made within 21 days. Reinstalling creates a new installation.

**How does CSV handle spreadsheet formulas?** CSV prefixes common leading formula markers with an apostrophe
and quotes fields. Importers and locale settings vary. JSON preserves literal data without spreadsheet formulas.

## Support and service levels

* Support channel: [support email or service desk URL]
* Hours: business days, [time zone]
* First response target: 1 business day for all requests, 4 business hours for security reports
* Fix target: data-loss or security issues prioritized immediately; other defects in the next scheduled release
* Security reports: [security contact]. Coordinated disclosure, acknowledgement within 1 business day.
* Privacy policy: [privacy policy URL]. Terms: [terms URL]

## Listing assets to produce

* Logo (144x144), banner, and 3 to 5 screenshots of the dashboard (the offline demo is a good source)
* Short demo video of plan, diff review and rollback

## Compatibility

Confluence Cloud only. Atlassian Forge, runtime `nodejs22.x`, UI Kit 2.
