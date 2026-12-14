// Pure presentation helpers shared by the Forge UI Kit 2 frontend. No UI imports,
// so they run (and are tested) in plain Node.

import { filterFindings } from '../engine/graph-analyzer.mjs';
import { computeContextBlastRadius, rankBlastRadius } from '../engine/twg-context.mjs';

export const ROVO_AGENT_NAME = 'LinkGuard Steward';
export const ROVO_AGENT_KEY = 'linkguard-steward';
export const ROVO_AGENT_STARTERS = Object.freeze([
  'Audit this Confluence space for broken links and AI readiness',
  'Which stale or broken pages here have the highest blast radius and who owns them',
  'Inspect the current page for link defects and Teamwork Graph owners',
  'Plan a dry-run link rewrite to fix a renamed page title in this space',
]);

export const FINDING_TYPES = [
  { value: 'all', label: 'All types' },
  { value: 'broken-link', label: 'Broken links' },
  { value: 'unverified-link', label: 'Unverified links' },
  { value: 'broken-anchor', label: 'Broken anchors' },
  { value: 'orphan-page', label: 'Orphan pages' },
  { value: 'stale-page', label: 'Stale pages' },
  { value: 'duplicate-title', label: 'Duplicate titles' },
  { value: 'dead-end-page', label: 'Dead-end pages' },
  { value: 'unsafe-link', label: 'Unsafe links' },
  { value: 'redirect-cycle', label: 'Redirect cycles' },
];

export const SEVERITIES = [
  { value: 'all', label: 'Any severity' },
  { value: 'high', label: 'High' },
  { value: 'medium', label: 'Medium' },
  { value: 'low', label: 'Low' },
];

export const REWRITE_OPERATIONS = [
  { value: 'renameTitle', label: 'Rename a page title' },
  { value: 'moveSpace', label: 'Move pages to another space' },
  { value: 'replaceUrlPrefix', label: 'Replace a URL prefix' },
];

export function emptyFilters() {
  return { type: 'all', severity: 'all', spaceKey: 'all', query: '' };
}

export function scoreBand(score) {
  if (score >= 80) return { label: 'Ready', appearance: 'success' };
  if (score >= 50) return { label: 'Needs work', appearance: 'inprogress' };
  return { label: 'At risk', appearance: 'removed' };
}

export function kpiCards(summary) {
  const band = scoreBand(summary.readiness.score);
  return [
    { id: 'readiness', label: 'Rovo / AI readiness', value: `${summary.readiness.score}`, suffix: '/ 100', appearance: band.appearance, hint: band.label },
    { id: 'broken-links', label: 'Broken internal links', value: summary.brokenLinks, appearance: summary.brokenLinks ? 'removed' : 'success' },
    { id: 'broken-anchors', label: 'Broken anchors', value: summary.brokenAnchors, appearance: summary.brokenAnchors ? 'removed' : 'success' },
    { id: 'orphans', label: 'Orphan pages', value: summary.orphanPages, appearance: summary.orphanPages ? 'inprogress' : 'success' },
    { id: 'stale', label: 'Stale pages', value: summary.stalePages, appearance: summary.stalePages ? 'inprogress' : 'success' },
    { id: 'duplicates', label: 'Duplicate titles', value: summary.duplicateTitles, appearance: summary.duplicateTitles ? 'inprogress' : 'success' },
  ];
}

export function visibleFindings(findings, filters) {
  return filterFindings(findings, filters);
}

export function severityAppearance(severity) {
  return severity === 'high' ? 'removed' : severity === 'medium' ? 'inprogress' : 'default';
}

/** Build a rewrite operation object from the form fields, or an error message. */
export function buildOperation(kind, form) {
  const f = (k) => String(form[k] ?? '').trim();
  if (kind === 'renameTitle') {
    if (!f('spaceKey') || !f('from') || !f('to')) return { error: 'Space key, current title and new title are all required.' };
    return { op: { op: 'renameTitle', spaceKey: f('spaceKey'), from: f('from'), to: f('to') }, spaceKeys: [f('spaceKey')] };
  }
  if (kind === 'moveSpace') {
    if (!f('fromSpace') || !f('toSpace')) return { error: 'Both space keys are required.' };
    const titles = f('titles') ? f('titles').split('\n').map((t) => t.trim()).filter(Boolean) : undefined;
    return { op: { op: 'moveSpace', fromSpace: f('fromSpace'), toSpace: f('toSpace'), ...(titles ? { titles } : {}) }, spaceKeys: [f('fromSpace'), f('toSpace')] };
  }
  if (kind === 'replaceUrlPrefix') {
    if (!f('from') || !f('to')) return { error: 'Both URL prefixes are required.' };
    return { op: { op: 'replaceUrlPrefix', from: f('from'), to: f('to') }, spaceKeys: f('spaceKey') ? [f('spaceKey')] : [] };
  }
  return { error: 'Choose an operation.' };
}

export function planHeadline(plan) {
  const s = plan.summary;
  if (!s.pagesChanged && s.conflicts) return `Nothing can be changed: ${s.conflicts} conflict(s).`;
  return `${s.pagesChanged} page(s) would change with ${s.edits} edit(s); ${s.conflicts} conflict(s), ${s.skipped} skipped.`;
}

/** Truncate long text for in-page preview while saying how much was cut. */
export function previewText(text, limit = 6000) {
  if (text.length <= limit) return { text, truncated: false };
  return { text: text.slice(0, limit) + `\n... (${text.length - limit} more characters)`, truncated: true };
}

export function freshnessText(health) {
  if (health.dateStatus === 'future' || health.staleDays < 0) return 'Last update is dated in the future.';
  if (health.staleDays == null) return 'Date unavailable';
  return health.stale ? `Stale: not updated for ${health.staleDays} days.` : `Updated ${health.staleDays} days ago.`;
}

export function licenseLabel(tier) {
  return {
    licensed: 'Marketplace license active',
    trial: 'Marketplace trial',
    free: 'Marketplace free tier',
    community: 'Community / Sharing installation',
    development: 'Development installation',
  }[tier] || '';
}

export function mcpEndpointFor(appId) {
  const clean = typeof appId === 'string' && /^[0-9a-f-]{36}$/i.test(appId.trim()) ? appId.trim() : '<appId>';
  return `https://mcp.atlassian.com/forge/${clean}`;
}

export function rovoPromptForPage({ pageId, title, spaceKey } = {}) {
  const label = title ? `"${title}" (page ${pageId})` : `page ${pageId || 'current'}`;
  const spacePart = spaceKey ? ` in space ${spaceKey}` : '';
  return `Inspect ${label}${spacePart} for broken links, staleness, Teamwork Graph owners, and context blast radius.`;
}

export function summarizeTwgContext(twg) {
  if (!twg || typeof twg !== 'object') {
    return {
      status: 'unavailable',
      statusLabel: 'Teamwork Graph unavailable',
      appearance: 'default',
      ownersText: 'Unavailable',
      contributorsText: 'Unavailable',
      teamsText: 'Unavailable',
      linkedCount: 0,
      warning: '',
    };
  }
  const status = twg.twgStatus || 'unavailable';
  const statusLabel = status === 'ok' ? 'Teamwork Graph connected'
    : status === 'query-error' ? 'Teamwork Graph query error'
      : status === 'empty-or-scope-ungranted' ? 'Teamwork Graph empty or scope ungranted'
        : 'Teamwork Graph unavailable';
  const appearance = status === 'ok' ? 'success'
    : status === 'query-error' ? 'removed'
      : status === 'empty-or-scope-ungranted' ? 'inprogress'
        : 'default';
  const names = (arr) => (Array.isArray(arr) && arr.length ? arr.map((x) => x.displayName || x.accountId || x.id).join(', ') : 'None resolved');
  const warning = Array.isArray(twg.warnings) && twg.warnings.length ? String(twg.warnings[0]) : '';
  return {
    status, statusLabel, appearance,
    ownersText: names(twg.owners),
    contributorsText: names(twg.contributors),
    teamsText: names(twg.teams),
    linkedCount: Array.isArray(twg.linkedPages) ? twg.linkedPages.length : 0,
    warning,
  };
}

export function rankTopRiskPages(report, twgByPageId = {}, limit = 10) {
  if (!report || !Array.isArray(report.findings)) return [];
  const byPage = new Map();
  for (const f of report.findings) {
    if (!byPage.has(f.pageId)) byPage.set(f.pageId, []);
    byPage.get(f.pageId).push(f);
  }
  const entries = [];
  for (const [pageId, findings] of byPage.entries()) {
    const health = report.perPage?.[pageId] || {};
    const first = findings[0];
    const twgContext = twgByPageId instanceof Map ? twgByPageId.get(pageId) : twgByPageId[pageId];
    const row = computeContextBlastRadius({
      page: { id: pageId, spaceKey: first.spaceKey, title: first.pageTitle },
      health, findings, twgContext: twgContext || null,
    });
    if (row.baseDefectWeight > 0) entries.push(row);
  }
  return rankBlastRadius(entries).slice(0, limit);
}

/** Convert complete inline content into independently decodable, UI-sized pages. */
export function inlineArtifactParts(text) {
  const bytes = new TextEncoder().encode(text);
  const parts = [];
  for (let offset = 0; offset < bytes.length; offset += 30_000) {
    const part = bytes.subarray(offset, offset + 30_000);
    parts.push(btoa(String.fromCharCode(...part)));
  }
  return parts.length ? parts : [''];
}

/** Reassemble and verify ordered transport pages before offering a whole-file copy. */
export async function assembleArtifact(file, fetchPage) {
  const bytes = new Uint8Array(file.bytes);
  let offset = 0;
  for (let index = 0; index < file.pageCount; index++) {
    const part = Uint8Array.from(atob(await fetchPage(index)), (char) => char.charCodeAt(0));
    bytes.set(part, offset);
    offset += part.length;
  }
  if (offset !== file.bytes) throw new Error('The file is incomplete. Generate it again.');
  const hash = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
  const hex = Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
  if (hex !== file.sha256) throw new Error('The file could not be verified. Generate it again.');
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}
