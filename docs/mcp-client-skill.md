# LinkGuard MCP Client Skill (MIT)

Use this open-source skill with any MCP-compatible coding assistant (Claude Code, Cursor, VS Code, or Rovo Dev CLI) connected to LinkGuard's Forge MCP endpoint:

```text
https://mcp.atlassian.com/forge/<appId>
```

Replace `<appId>` with the UUID written into `manifest.yml` (`app.id` suffix) after running `forge register` and `forge deploy -e production`.

## 1. Admin Enablement (Atlassian Cloud)

1. Install **LinkGuard & Stale-Doc Audit** (`v1.1.0`) on your Confluence Cloud site and approve the read-only Confluence and Teamwork Graph scopes (`read:page:confluence`, `read:space:confluence`, `read:content-details:confluence`, `storage:app`, `read:graph:page:confluence`, `read:graph:space:confluence`, `read:graph:user:atlassian`, `read:graph:team:atlassian`).
2. In **Atlassian Administration -> Apps -> Sites -> Connected apps -> LinkGuard**, enable **Rovo MCP** tools for your site.
3. Configure your MCP client to connect to `https://mcp.atlassian.com/forge/<appId>` using Atlassian OAuth (each call executes strictly as the signed-in Confluence user).

## 2. Example MCP Client Configuration

```json
{
  "mcpServers": {
    "linkguard": {
      "url": "https://mcp.atlassian.com/forge/<appId>"
    }
  }
}
```

## 3. Available Read-Only MCP Tools (`actionVerb: GET`)

All four tools are strictly read-only, cap serialized responses under `100 KB`, derive caller identity exclusively from Atlassian OAuth session context, and send zero data outside Atlassian Cloud.

| Tool Key | Purpose | Inputs |
|---|---|---|
| `audit-space-health` | Scan a Confluence space and compute AI/Rovo readiness score and findings | `spaceKey?` (string), `staleDays?` (integer `1..3650`) |
| `inspect-page-context` | Return page findings, freshness, Teamwork Graph owners/contributors/linked pages, and blast radius | `pageId?` (numeric string), `staleDays?` (integer `1..3650`) |
| `find-stale-doc-owners` | Rank the highest blast-radius stale or broken pages in a space with Teamwork Graph owners and teams | `spaceKey?` (string), `staleDays?` (integer `1..3650`), `limit?` (integer `1..20`) |
| `plan-safe-link-fix` | Generate a dry-run bulk link rewrite plan, unified diffs, and SHA-256 rollback manifest (writes nothing) | `operationType` (`renameTitle` \| `moveSpace` \| `replaceUrlPrefix`), `from`, `to`, `spaceKey?`, `titles?` |

## 4. Recommended IDE Agent Workflow

1. **Before referencing Confluence runbooks in code or PRs:**
   - Run `audit-space-health` for your engineering space (e.g., `spaceKey: "ENG"`).
   - Check `summary.readiness.score` and `partial`.
2. **Before refactoring or renaming a documented service:**
   - Run `inspect-page-context` on the architecture or runbook page ID to see inbound references, Teamwork Graph owners, and `blastRadius`.
   - Run `plan-safe-link-fix` with `operationType: "renameTitle"` or `"replaceUrlPrefix"` to preview every Confluence link that would break and capture the SHA-256 rollback manifest.
3. **During weekly documentation hygiene:**
   - Run `find-stale-doc-owners` (`limit: 10`) to produce an owner-attributed triage list for Slack or sprint planning.

## 5. Safety Rules for Third-Party MCP Agents

- **Never fabricate write actions.** LinkGuard cannot modify Confluence pages; present dry-run diffs for human review.
- **Never supply identity fields.** Do not pass `accountId`, `caller`, or `userId` arguments; the backend rejects caller-spoofing parameters.
- **Surface degraded Teamwork Graph status.** If `twgStatus` is `"empty-or-scope-ungranted"` or `"unavailable"`, tell the developer that Teamwork Graph scopes or graph records were unavailable rather than claiming the page has no human owner.

## License

MIT — see `LICENSE`.
