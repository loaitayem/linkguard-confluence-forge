// Forge backend: resolver functions and the weekly scheduled audit.
//
// Interactive requests read Confluence as the viewer. The scheduled audit
// uses the app identity. Both persist their snapshots in Forge app storage.
//
// `@forge/api` and `@forge/resolver` are loaded lazily inside the default
// adapters, so this module imports cleanly in plain Node with no node_modules.
// Tests inject `confluenceClient`, `storageClient` (and `forgeApi`) to run the
// exact production code paths offline.

import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { analyzeSite, sliceAnalysis, DEFAULT_STALE_DAYS } from './engine/graph-analyzer.mjs';
import { planRewrite } from './engine/rewrite-planner.mjs';
import { findingsToCsv, toMarkdown, toJson } from './engine/report-exporter.mjs';
import {
  fetchPageTeamworkContext, computeContextBlastRadius, rankBlastRadius, validateCloudId, TwgValidationError,
} from './engine/twg-context.mjs';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Forge storage allows 240 KiB per value. Every chunk stays at or below 240,000 bytes. */
export const MAX_STORAGE_VALUE_BYTES = 240_000;
const CHUNK_TARGET_CHARS = 150_000;
export const PAGE_LIMIT = 250;
export const MAX_RETRIES = 5;
export const MAX_PAGES_PER_SCAN = 5000;
export const MAX_SPACES_PER_SCAN = 50;
export const RESPONSE_FINDINGS_LIMIT = 2000;
const MAX_WAIT_MS = 30_000;
const SCAN_BUDGET_MS = 20_000;
const SCHEDULED_BUDGET_MS = 24_000;
const HISTORY_LIMIT = 52;
const MAX_OPERATIONS = 20;
export const ROVO_MAX_RESPONSE_BYTES = 100_000;
const ROVO_SAFE_RESPONSE_BYTES = 99_500;
const FORBIDDEN_IDENTITY_PARAMS = ['accountId', 'caller', 'callerAccountId', 'userId', 'impersonate', 'asUser', 'license'];

const SPACE_KEY_RE = /^[A-Za-z0-9~._-]{1,255}$/;
const PAGE_ID_RE = /^\d{1,20}$/;
const ARTIFACT_PAGE_BYTES = 95_000;
const ARTIFACT_LIFETIME_MS = 20 * 60_000;
const FORMATS = { csv: ['text/csv', 'csv'], markdown: ['text/markdown', 'md'], json: ['application/json', 'json'] };

export class ConfluenceApiError extends Error {
  constructor(status, path, message) {
    super(message || `Confluence API returned ${status} for ${path}`);
    this.name = 'ConfluenceApiError';
    this.status = status;
    this.path = path;
  }
}

export class InputError extends Error {
  constructor(code, message) { super(message); this.name = 'InputError'; this.code = code; }
}

// ---------------------------------------------------------------------------
// Default adapters (lazy @forge/api)
// ---------------------------------------------------------------------------

async function loadForgeApi() {
  try {
    return await import('@forge/api');
  } catch (err) {
    throw new Error('@forge/api is only available inside the Forge runtime (or after `npm install`). ' +
      'Inject confluenceClient and storageClient to run this code elsewhere.', { cause: err });
  }
}

/** Confluence REST adapter for either Forge identity. */
export function createDefaultConfluenceClient(loader = loadForgeApi, asViewer = false) {
  return {
    async get(path, { signal } = {}) {
      const mod = await loader();
      const api = mod.default ?? mod.api;
      const trusted = mod.assumeTrustedRoute ? mod.assumeTrustedRoute(path) : path;
      const identity = asViewer ? api.asUser() : api.asApp();
      return identity.requestConfluence(trusted, { headers: { Accept: 'application/json' }, signal });
    },
  };
}

/** Storage client backed by Forge app storage. */
export function createDefaultStorageClient(loader = loadForgeApi) {
  const store = async () => {
    const mod = await loader();
    return mod.storage ?? mod.default.storage;
  };
  return {
    async get(key) { return (await store()).get(key); },
    async set(key, value) { return (await store()).set(key, value); },
    async delete(key) { return (await store()).delete(key); },
  };
}

/** Teamwork Graph adapter using the invoking user's identity. */
export function createDefaultTwgClient(loader = loadForgeApi) {
  return {
    async requestTeamworkGraph(query, variables) {
      const mod = await loader();
      const api = mod.default ?? mod.api;
      const identity = api.asUser();
      if (typeof identity?.requestTeamworkGraph !== 'function') {
        throw new Error('requestTeamworkGraph is unavailable in this Forge runtime');
      }
      return identity.requestTeamworkGraph(query, variables);
    },
  };
}

function resolveDeps(deps = {}) {
  const loader = deps.forgeApi ? async () => deps.forgeApi : loadForgeApi;
  return {
    confluence: deps.confluenceClient ?? createDefaultConfluenceClient(loader),
    viewer: deps.viewerClient ?? (deps.confluenceClient ? null : createDefaultConfluenceClient(loader, true)),
    twg: deps.twgClient ?? (deps.confluenceClient && !deps.forgeApi ? null : createDefaultTwgClient(loader)),
    offline: !!deps.confluenceClient && !deps.viewerClient,
    storage: deps.storageClient ?? createDefaultStorageClient(loader),
    env: deps.env ?? process.env,
    now: deps.now ?? (() => new Date()),
    nowMs: deps.nowMs ?? (() => Date.now()),
    sleep: deps.sleep ?? ((ms, signal) => delay(ms, undefined, { signal })),
    maxRetries: deps.maxRetries ?? MAX_RETRIES,
    maxPages: deps.maxPages ?? MAX_PAGES_PER_SCAN,
    maxSpaces: deps.maxSpaces ?? MAX_SPACES_PER_SCAN,
  };
}

// ---------------------------------------------------------------------------
// Confluence REST access: validation, retry, cursor pagination
// ---------------------------------------------------------------------------

/** Only relative Confluence v2 API paths are ever requested. Anything else is refused. */
export function assertSafeApiPath(path) {
  if (typeof path !== 'string' || path.length === 0 || path.length > 2000) throw new InputError('bad-path', 'Invalid API path');
  if (!path.startsWith('/wiki/api/v2/')) throw new InputError('bad-path', `Refusing non-Confluence-API path: ${path.slice(0, 60)}`);
  const pathname = path.split('?')[0];
  if (/%(?:2e|2f|5c|25)/i.test(pathname) || path.includes('#')) throw new InputError('bad-path', 'Refusing encoded path delimiters');
  if (pathname.includes('..') || pathname.includes('//') || pathname.includes('\\')) throw new InputError('bad-path', 'Refusing suspicious API path');
  for (let i = 0; i < path.length; i++) {
    const c = path.charCodeAt(i);
    if (c <= 32 || c === 127) throw new InputError('bad-path', 'Refusing API path with whitespace or control characters');
  }
  return path;
}

function headerOf(res, name) {
  const h = res && res.headers;
  if (!h) return null;
  if (typeof h.get === 'function') return h.get(name);
  const key = Object.keys(h).find((k) => k.toLowerCase() === name);
  return key ? h[key] : null;
}

/** Retry-After as milliseconds: delta-seconds or an HTTP date. Null when absent or unusable. */
export function parseRetryAfter(value, nowMs = Date.now()) {
  if (value === null || value === undefined || value === '') return null;
  const s = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Math.min(MAX_WAIT_MS, Math.round(parseFloat(s) * 1000));
  const t = Date.parse(s);
  if (Number.isFinite(t)) return Math.max(0, Math.min(MAX_WAIT_MS, t - nowMs));
  return null;
}

const budgetStopped = () => new InputError('scan-budget', 'Scan stopped at its time budget');

async function withinDeadline(deps, deadlineMs, work) {
  if (deadlineMs === Infinity) return work();
  const remaining = deadlineMs - deps.nowMs();
  if (remaining <= 0) throw budgetStopped();
  const controller = new AbortController();
  let timer;
  try {
    const result = await Promise.race([
      new Promise((_, reject) => {
        timer = setTimeout(() => { reject(budgetStopped()); controller.abort(); }, remaining);
      }),
      work(controller.signal),
    ]);
    if (deps.nowMs() >= deadlineMs) throw budgetStopped();
    return result;
  } finally { clearTimeout(timer); }
}

function headerNext(value) {
  for (const match of String(value || '').matchAll(/<([^>]+)>((?:[^,"']|"[^"]*"|'[^']*')*)/g)) {
    const relation = /(?:^|;)\s*rel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^;\s]+))/i.exec(match[2]);
    if (relation && (relation[1] ?? relation[2] ?? relation[3]).split(/\s+/).includes('next')) return match[1];
  }
  return null;
}

async function requestPage(deps, path, deadlineMs) {
  assertSafeApiPath(path);
  for (let attempt = 0; ; attempt++) {
    const result = await withinDeadline(deps, deadlineMs, async (signal) => {
      const res = await deps.confluence.get(path, { signal });
      return res.status >= 200 && res.status < 300
        ? { body: await res.json(), next: headerNext(headerOf(res, 'link')) }
        : { status: res.status, retryAfter: headerOf(res, 'retry-after') };
    });
    const { status } = result;
    if (status === undefined) return result;
    if (status !== 429 && status !== 503) throw new ConfluenceApiError(status, path);
    if (attempt >= deps.maxRetries) throw new ConfluenceApiError(status, path, `Rate limited (${status}) after ${attempt} retries`);
    const wait = parseRetryAfter(result.retryAfter, deps.nowMs()) ?? Math.min(MAX_WAIT_MS, 500 * 2 ** attempt);
    if (wait >= deadlineMs - deps.nowMs()) throw budgetStopped();
    await withinDeadline(deps, deadlineMs, (signal) => deps.sleep(wait, signal));
  }
}

async function requestJson(deps, path, deadlineMs = Infinity) {
  return (await requestPage(deps, path, deadlineMs)).body;
}

function cursorPath(firstPath, next) {
  const [collection] = firstPath.split('?');
  const path = assertSafeApiPath(next.startsWith('?') ? collection + next : next.startsWith('/api/v2/') ? '/wiki' + next : next);
  if (path.split('?')[0] !== collection) throw new InputError('bad-path', 'Refusing pagination outside the requested collection');
  // Keep fixed request filters if the server returns the cursor alone.
  const url = new URL(path, 'https://confluence.invalid');
  const initial = new URL(firstPath, url);
  for (const key of new Set(initial.searchParams.keys())) {
    if (key === 'cursor') continue;
    url.searchParams.delete(key);
    for (const value of initial.searchParams.getAll(key)) url.searchParams.append(key, value);
  }
  return url.pathname + url.search;
}

/** Follow cursors until exhaustion, an eligible item cap or the scan deadline. */
export async function fetchAll(deps, firstPath, { maxItems = Infinity, deadlineMs = Infinity, eligible = () => true } = {}) {
  const items = [];
  const visited = new Set();
  let path = firstPath;
  const outcome = (partialReason) => ({ items, partial: !!partialReason, partialReason, requests: visited.size });
  while (path) {
    if (visited.has(path)) return outcome('pagination repeated');
    if (items.length >= maxItems) return outcome('item cap');
    let result;
    try { result = await requestPage(deps, path, deadlineMs); }
    catch (error) {
      if (error.code === 'scan-budget') return outcome('time budget');
      throw error;
    }
    visited.add(path);
    if (!Array.isArray(result.body?.results)) throw new InputError('invalid-response', 'Confluence returned an invalid collection');
    for (const item of result.body.results) {
      if (!eligible(item)) continue;
      if (items.length >= maxItems) return outcome('item cap');
      items.push(item);
    }
    const next = result.body._links?.next || result.next;
    path = next ? cursorPath(firstPath, next) : null;
  }
  return outcome('');
}

// ---------------------------------------------------------------------------
// Chunked storage
// ---------------------------------------------------------------------------

const byteLength = (s) => Buffer.byteLength(s, 'utf8');
const storedSize = (s) => byteLength(JSON.stringify(s));

function keyPart(s) {
  let out = '';
  for (const ch of String(s)) {
    out += /[A-Za-z0-9._-]/.test(ch) ? ch : `#${ch.codePointAt(0).toString(16)}#`;
  }
  return out.length <= 60 ? out : `${out.slice(0, 24)}-${digest(out).slice(0, 32)}`;
}
export const reportKey = (scope) => `report:${keyPart(scope)}`;
const HISTORY_KEY = 'history:site';

/** Split a string into pieces whose JSON-encoded size stays under the storage limit. */
export function splitForStorage(text, limit = MAX_STORAGE_VALUE_BYTES) {
  const chunks = [];
  let i = 0;
  while (i < text.length) {
    let n = Math.min(CHUNK_TARGET_CHARS, text.length - i);
    for (;;) {
      let end = i + n;
      if (end < text.length) {
        const code = text.charCodeAt(end - 1);
        if (code >= 0xd800 && code <= 0xdbff) end -= 1; // never split a surrogate pair
      }
      const piece = text.slice(i, end);
      if (storedSize(piece) <= limit || piece.length <= 1) { chunks.push(piece); i = end; break; }
      n = Math.max(1, Math.floor(n * 0.75));
    }
  }
  return chunks;
}

const digest = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const chunkKey = (base, meta, index) => meta.generation
  ? `${base}:gen:${meta.generation}:chunk:${index}`
  : `${base}:${index}`; // Reports written before generation keys were introduced.

async function retireChunks(storage, base, meta) {
  if (!meta) return;
  let index = 0;
  const worker = async () => {
    while (index < meta.chunks) {
      const key = chunkKey(base, meta, index++);
      try { await storage.delete(key); } catch { /* a committed generation remains readable */ }
    }
  };
  await Promise.all(Array.from({ length: Math.min(meta.chunks, 8) }, worker));
}

async function publishChunks(storage, base, chunks, metadata) {
  const pointer = `${base}:meta`;
  const previous = await storage.get(pointer);
  const meta = { ...metadata, generation: randomUUID(), chunks: chunks.length };
  let written = 0;
  try {
    for (const chunk of chunks) {
      // Include the attempted key in cleanup if the write took effect before rejecting.
      const index = written++;
      await storage.set(chunkKey(base, meta, index), chunk);
    }
  } catch (error) {
    await retireChunks(storage, base, { ...meta, chunks: written });
    throw error;
  }
  // A failed pointer response can be ambiguous. Leave both sets of chunks
  // intact in that case, since the new pointer may already be visible.
  await storage.set(pointer, meta);
  await retireChunks(storage, base, previous);
  return meta;
}

export async function saveChunked(storage, base, value) {
  const json = JSON.stringify(value);
  return publishChunks(storage, base, splitForStorage(json), { bytes: byteLength(json), sha256: digest(json) });
}

export async function loadChunked(storage, base) {
  const pointer = `${base}:meta`;
  let meta = await storage.get(pointer);
  while (meta) {
    const pieces = [];
    for (let i = 0; i < meta.chunks; i++) {
      const piece = await storage.get(chunkKey(base, meta, i));
      if (typeof piece !== 'string') break;
      pieces.push(piece);
    }
    if (pieces.length === meta.chunks) {
      const json = pieces.join('');
      if (digest(json) === meta.sha256) return JSON.parse(json);
    }
    // A reader racing with post-commit cleanup can retry against the new pointer.
    const latest = await storage.get(pointer);
    if (!latest || (latest.generation === meta.generation && latest.sha256 === meta.sha256)) return null;
    meta = latest;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Input validation
// ---------------------------------------------------------------------------

function requireSpaceKey(v) {
  if (typeof v !== 'string' || !SPACE_KEY_RE.test(v)) throw new InputError('bad-space-key', 'A valid space key is required');
  return v;
}
function requirePageId(v) {
  const s = String(v ?? '');
  if (!PAGE_ID_RE.test(s)) throw new InputError('bad-page-id', 'A numeric page id is required');
  return s;
}
function staleDaysOf(v) {
  if (v === undefined || v === null || v === '') return DEFAULT_STALE_DAYS;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 3650) throw new InputError('bad-stale-days', 'staleDays must be a whole number from 1 to 3650');
  return n;
}
function pickNonEmpty(...values) {
  for (const v of values) {
    if (typeof v === 'string') {
      if (v.trim()) return v;
    } else if (v !== undefined && v !== null) {
      return v;
    }
  }
  return undefined;
}
function hostsOf(context) {
  const candidates = [
    context?.siteUrl,
    context?.extension?.siteUrl,
    context?.confluence?.url,
  ];
  for (const raw of candidates) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    try { return [new URL(raw).hostname.toLowerCase()]; } catch { /* ignore invalid URL */ }
  }
  return [];
}

// ---------------------------------------------------------------------------
// Loading pages
// ---------------------------------------------------------------------------

function extractPageLabels(p) {
  const raw = Array.isArray(p?.labels)
    ? p.labels
    : Array.isArray(p?.labels?.results)
      ? p.labels.results
      : [];
  return raw
    .map((item) => (typeof item === 'string' ? item : item?.name))
    .filter((name) => typeof name === 'string' && name.trim())
    .map((name) => name.trim().toLowerCase());
}

function toEnginePage(p, spaceKey) {
  return {
    id: String(p.id), title: p.title, spaceKey,
    body: (p.body && p.body.storage && p.body.storage.value) || '',
    lastModified: (p.version && p.version.createdAt) || p.createdAt || '',
    parentId: p.parentId ? String(p.parentId) : '',
    labels: extractPageLabels(p),
  };
}

const isPersonal = (space) => space.type === 'personal' || space.key?.startsWith('~');
const spaceInfo = (space) => ({
  id: requirePageId(space.id), key: space.key, name: space.name,
  homepageId: space.homepageId ? String(space.homepageId) : '',
});

async function getSpaceByKey(deps, key, deadlineMs) {
  const body = await requestJson(deps, `/wiki/api/v2/spaces?keys=${encodeURIComponent(key)}&limit=1`, deadlineMs);
  const space = (body.results || []).find((item) => item.key.toLowerCase() === key.toLowerCase());
  if (!space || isPersonal(space)) throw new InputError('space-not-found', `Space ${key} was not found or is outside the audit scope`);
  return spaceInfo(space);
}

async function loadSpacePages(deps, space, budget) {
  const path = `/wiki/api/v2/spaces/${encodeURIComponent(space.id)}/pages?limit=${PAGE_LIMIT}&body-format=storage&status=current`;
  const { items, partial, partialReason } = await fetchAll(deps, path, { maxItems: budget.remaining, deadlineMs: budget.deadlineMs });
  budget.remaining -= items.length;
  return { pages: items.map((p) => toEnginePage(p, space.key)), partial, partialReason };
}

function newBudget(deps, ms, maxPages) {
  return { deadlineMs: deps.nowMs() + ms, remaining: maxPages ?? deps.maxPages };
}

// ---------------------------------------------------------------------------
// Report assembly and persistence
// ---------------------------------------------------------------------------

function snapshot(analysis, extra) {
  const s = analysis.summary;
  return {
    at: analysis.generatedAt, score: s.readiness.score, pages: s.pages, brokenLinks: s.brokenLinks,
    brokenAnchors: s.brokenAnchors, orphanPages: s.orphanPages, stalePages: s.stalePages,
    duplicateTitles: s.duplicateTitles, ...extra,
  };
}

function accessFootprint(spaces, pages) {
  return { spaces: spaces.map((space) => space.id).sort(), pages: [...new Set(pages.map((page) => page.id))].sort() };
}

function reportFrom(deps, context, spaces, pages, coverage, staleDays) {
  const analysis = analyzeSite({
    spaces, pages, now: deps.now(), staleDays, siteHosts: hostsOf(context), cloud: true,
    completeSite: coverage.siteComplete,
    completeSpaces: coverage.spaces.filter((space) => space.complete).map((space) => space.key),
    // A REST result set does not prove that a missing target is truly absent.
    // Atlassian may omit a page because of restrictions or app access rules.
    unseenUnverified: !deps.offline,
  });
  return {
    ...analysis, coverage, partial: !!coverage.reason,
    partialReason: coverage.reason ? `Scan stopped (${coverage.reason}); results cover only the pages retrieved.` : '',
    access: accessFootprint(spaces, pages),
  };
}

const cacheKey = (d, scope) => reportKey(d.viewerKey ? `viewer:${d.viewerKey}:${scope}` : scope);

async function rememberReport(deps, scope, report) {
  const key = cacheKey(deps, scope);
  // Distinct pointers keep complete results available regardless of write
  // ordering between partial and complete scans from concurrent invocations.
  await saveChunked(deps.storage, report.partial ? `${key}:partial` : key, report);
}

function boundedList(items, maxItems, maxBytes, display = (item) => item) {
  const kept = [];
  let bytes = 2;
  for (const item of items) {
    if (kept.length === maxItems) break;
    const row = display(item);
    const size = storedSize(row) + 1;
    if (bytes + size > maxBytes) break;
    kept.push(row);
    bytes += size;
  }
  return kept;
}

function clientView(report) {
  const { perPage, access, ...rest } = report;
  const findings = boundedList(report.findings, RESPONSE_FINDINGS_LIMIT, 750_000);
  return { ...rest, findings, findingsTotal: report.findings.length, truncated: findings.length < report.findings.length };
}

async function runSpaceScan(deps, context, { spaceKey, staleDays, budget = newBudget(deps, SCAN_BUDGET_MS), space: resolvedSpace }) {
  let space;
  try { space = resolvedSpace ?? await getSpaceByKey(deps, spaceKey, budget.deadlineMs); }
  catch (error) {
    if (error.code !== 'scan-budget') throw error;
    return reportFrom(deps, context, [], [], { siteComplete: false, spaces: [], reason: 'time budget' }, staleDays);
  }
  const loaded = await loadSpacePages(deps, space, budget);
  const coverage = {
    siteComplete: false, spaces: [{ key: space.key, pages: loaded.pages.length, complete: !loaded.partial }],
    reason: loaded.partialReason === 'item cap' ? 'page budget' : loaded.partialReason,
  };
  const report = reportFrom(deps, context, [space], loaded.pages, coverage, staleDays);
  await rememberReport(deps, `space:${space.key}`, report);
  return report;
}

async function runSiteScan(deps, context, { staleDays, budget = newBudget(deps, SCAN_BUDGET_MS) }) {
  const spaceList = await fetchAll(deps, `/wiki/api/v2/spaces?limit=${PAGE_LIMIT}&status=current`, {
    maxItems: deps.maxSpaces, deadlineMs: budget.deadlineMs, eligible: (space) => !isPersonal(space),
  });
  const spaces = [];
  const pages = [];
  const coverage = {
    spaces: [], spaceEnumerationComplete: !spaceList.partial, siteComplete: false,
    reason: spaceList.partialReason === 'item cap' ? 'space cap' : spaceList.partialReason,
  };
  for (const raw of spaceList.items) {
    const space = spaceInfo(raw);
    const loaded = await loadSpacePages(deps, space, budget);
    coverage.spaces.push({ key: space.key, pages: loaded.pages.length, complete: !loaded.partial });
    if (loaded.partial) {
      coverage.reason ||= loaded.partialReason === 'item cap' ? 'page budget' : loaded.partialReason;
      // A space with no fetched pages has no graph coverage at all.
      if (!loaded.pages.length) continue;
    }
    spaces.push(space);
    pages.push(...loaded.pages);
  }
  coverage.siteComplete = !coverage.reason;
  const report = reportFrom(deps, context, spaces, pages, coverage, staleDays);
  if (spaceList.requests) await rememberReport(deps, 'site', report);
  // Site-derived slices can contain cross-space references. Only the offline
  // runner and the internal scheduler store them; viewer space caches are
  // produced independently with exactly that space's access footprint.
  if (!deps.viewerKey && !report.partial) {
    for (const space of spaces) {
      const slice = sliceAnalysis(report, space.key);
      if (slice) await rememberReport(deps, `space:${space.key}`, slice);
    }
  }
  const historyKey = deps.viewerKey ? `history:viewer:${deps.viewerKey}` : HISTORY_KEY;
  const prior = (await deps.storage.get(historyKey)) || [];
  const signature = digest(JSON.stringify([report.access, staleDays]));
  const samples = prior.filter((entry) => !deps.viewerKey || entry.signature === signature);
  if (!report.partial) {
    samples.push(snapshot(report, deps.viewerKey ? { signature, partial: false } : { partial: false }));
    await deps.storage.set(historyKey, samples.slice(-HISTORY_LIMIT));
  }
  return { report, history: report.partial ? [] : samples.slice(-HISTORY_LIMIT).map(({ signature, ...entry }) => entry) };
}

// ---------------------------------------------------------------------------
// Resolver authorization, licensing and artifacts
// ---------------------------------------------------------------------------

function ok(data) { return { ok: true, ...data }; }
function fail(err) {
  if (err instanceof ConfluenceApiError && (err.status === 401 || err.status === 403 || err.status === 404)) {
    return { ok: false, error: { code: 'access-denied', message: 'The requested Confluence content is unavailable to you.' } };
  }
  const code = (err instanceof InputError || err instanceof TwgValidationError) ? err.code
    : err instanceof ConfluenceApiError ? `confluence-${err.status}` : 'internal-error';
  const message = (err instanceof InputError || err instanceof TwgValidationError) ? err.message
    : err instanceof ConfluenceApiError ? `Confluence returned HTTP ${err.status}.` : 'The request could not be completed.';
  return { ok: false, error: { code, message } };
}

function requireAccess(deps, context) {
  if (deps.offline) return deps;
  // Resolver context is populated by Forge. Payload and extension fields cannot establish identity.
  if (typeof context.accountId !== 'string' || !context.accountId || !deps.viewer) {
    throw new InputError('access-denied', 'Sign in to Confluence to use LinkGuard.');
  }
  return { ...deps, confluence: deps.viewer, viewerKey: digest(context.accountId) };
}

/**
 * Dual-mode license check:
 * 1. When `context.license` is present, require `context.license.active === true`.
 * 2. In DEVELOPMENT / STAGING without a license object, return `'development'`.
 * 3. When `env?.LINKGUARD_REQUIRE_LICENSE === 'true'` and no license is present, fail closed.
 * 4. Otherwise allow `'community'` mode (unblocks unlicensed Sharing installs).
 */
export function requireLicense(context = {}, env = process.env, { nowMs = Date.now, offline = false } = {}) {
  if (offline) return 'development';
  const license = context?.license;
  if (license !== undefined && license !== null) {
    if (license.active === true) {
      if (license.trial === true || license.isEvaluation === true || Date.parse(license.trialEndDate) > nowMs()) return 'trial';
      if (license.type === 'FREE' || license.type === 'free') return 'free';
      return 'licensed';
    }
    throw new InputError('unlicensed', 'An active LinkGuard license or trial is required. Ask your site administrator to manage the subscription in Atlassian.');
  }
  if (['DEVELOPMENT', 'STAGING'].includes(String(context?.environmentType).toUpperCase())) return 'development';
  if (env?.LINKGUARD_REQUIRE_LICENSE === 'true') {
    throw new InputError('unlicensed', 'An active LinkGuard license or trial is required. Ask your site administrator to manage the subscription in Atlassian.');
  }
  return 'community';
}

function extractCloudId(context = {}) {
  const candidates = [context.cloudId, context.extension?.cloudId];
  if (typeof context.installContext === 'string') {
    const match = /site\/([A-Za-z0-9-]{8,64})$/.exec(context.installContext);
    if (match) candidates.push(match[1]);
  }
  if (context.payloadCloudId) candidates.push(context.payloadCloudId);
  for (const raw of candidates) {
    if (!raw) continue;
    try { return validateCloudId(raw); } catch { /* ignore unusable candidate */ }
  }
  return null;
}

async function resolvePageTwgContext(deps, context, pageId, spaceId) {
  const cloudId = extractCloudId(context);
  if (!cloudId) {
    return {
      twgStatus: 'unavailable', pageAri: null, spaceAri: null,
      owners: [], contributors: [], creator: null, linkedPages: [], teams: [],
      warnings: ['Cloud ID is unavailable in invocation context.'],
    };
  }
  return fetchPageTeamworkContext({ cloudId, pageId, spaceId, twgClient: deps.twg, timeoutMs: 3500 });
}

function assertNoSpoofedIdentity(payload) {
  if (!payload || typeof payload !== 'object') return;
  for (const key of FORBIDDEN_IDENTITY_PARAMS) {
    if (Object.hasOwn(payload, key) && payload[key] !== undefined) {
      throw new InputError('forbidden-identity-param', `Action input "${key}" is forbidden; caller identity comes strictly from Atlassian session context.`);
    }
  }
}

export function capRovoResponse(response, maxBytes = ROVO_SAFE_RESPONSE_BYTES) {
  if (byteLength(JSON.stringify(response)) <= maxBytes) return response;
  const copy = JSON.parse(JSON.stringify(response));
  copy.truncated = true;
  if (Array.isArray(copy.pages)) {
    for (const p of copy.pages) {
      if (typeof p.diff === 'string' && p.diff.length > 800) p.diff = `${p.diff.slice(0, 800)}\n... (truncated)`;
    }
  }
  const trimOrder = ['findings', 'pages', 'rankedPages', 'rollbackDigests', 'conflicts', 'skipped', 'warnings'];
  for (const field of trimOrder) {
    while (Array.isArray(copy[field]) && copy[field].length > 0 && byteLength(JSON.stringify(copy)) > maxBytes) {
      const nextLen = Math.floor(copy[field].length / 2);
      copy[field] = copy[field].slice(0, nextLen);
    }
  }
  if (copy.teamworkGraph && Array.isArray(copy.teamworkGraph.linkedPages)) {
    while (copy.teamworkGraph.linkedPages.length > 0 && byteLength(JSON.stringify(copy)) > maxBytes) {
      copy.teamworkGraph.linkedPages = copy.teamworkGraph.linkedPages.slice(0, Math.floor(copy.teamworkGraph.linkedPages.length / 2));
    }
  }
  if (byteLength(JSON.stringify(copy)) <= maxBytes) return copy;
  const fallback = {
    ok: copy.ok !== false,
    action: String(copy.action || 'linkguard').slice(0, 64),
    truncated: true,
    note: 'Response exceeded the 100 KB Rovo payload cap and was summarized.',
    summary: copy.summary ?? null,
  };
  if (byteLength(JSON.stringify(fallback)) <= maxBytes) return fallback;
  const minimal = {
    ok: fallback.ok,
    action: fallback.action,
    truncated: true,
    note: fallback.note,
    summary: null,
  };
  if (typeof copy.summary === 'string') {
    const budget = Math.max(0, maxBytes - byteLength(JSON.stringify(minimal)) - 32);
    if (budget > 0) {
      let cut = copy.summary.slice(0, budget);
      while (cut.length > 0 && byteLength(JSON.stringify({ ...minimal, summary: cut })) > maxBytes) {
        cut = cut.slice(0, Math.floor(cut.length * 0.75));
      }
      minimal.summary = cut;
    }
  }
  return minimal;
}

function rovoLimitOf(value, fallback = 5) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 20) throw new InputError('bad-limit', 'limit must be a whole number from 1 to 20');
  return n;
}

function requireNonEmptyText(value, code, label, maxLen = 500) {
  if (typeof value !== 'string') throw new InputError(code, `${label} is required`);
  const s = value.trim();
  if (!s || s.length > maxLen) throw new InputError(code, `${label} must be between 1 and ${maxLen} characters`);
  return s;
}

async function checkPermission(deps, access, deadlineMs) {
  if (deps.offline) return true;
  if (!access || (!access.spaces.length && access.pages.length)) return false;
  const matchIds = async (collection, param, ids) => {
    // Batch requests keep a large authorization footprint within the Forge deadline.
    const batches = [];
    for (let i = 0; i < ids.length; i += 50) batches.push(ids.slice(i, i + 50));
    for (let i = 0; i < batches.length; i += 5) {
      const checked = await Promise.all(batches.slice(i, i + 5).map(async (batch) => {
        const query = new URLSearchParams({ limit: String(batch.length), status: 'current' });
        for (const id of batch) query.append(param, id);
        const result = await fetchAll(deps, `/wiki/api/v2/${collection}?${query}`, { maxItems: batch.length, deadlineMs });
        if (result.partial) return false;
        const visible = new Set(result.items.map((item) => String(item.id)));
        return batch.every((id) => visible.has(id));
      }));
      if (checked.includes(false)) return false;
    }
    return true;
  };
  if (!access.spaces.length) await requestJson(deps, '/wiki/api/v2/spaces?limit=1', deadlineMs);
  return await matchIds('spaces', 'ids', access.spaces) && await matchIds('pages', 'id', access.pages);
}

async function cachedReport(deps, scope, deadlineMs, accept = () => true) {
  const key = cacheKey(deps, scope);
  for (const candidate of [key, `${key}:partial`]) {
    const report = await loadChunked(deps.storage, candidate);
    if (report && accept(report) && await checkPermission(deps, report.access, deadlineMs)) return report;
  }
  return null;
}

const artifactKey = (deps, kind) => `artifact:${kind}:${deps.viewerKey ?? 'offline'}`;

async function createArtifact(deps, kind, content, info, access) {
  const bytes = byteLength(content);
  const sha256 = digest(content);
  if (storedSize(content) < 1_000_000) return { ...info, content, bytes, sha256 };
  const chunks = splitForStorage(content, ARTIFACT_PAGE_BYTES);
  const meta = await publishChunks(deps.storage, artifactKey(deps, kind), chunks, {
    bytes, sha256, access, expiresAt: deps.nowMs() + ARTIFACT_LIFETIME_MS,
  });
  return { ...info, bytes, sha256, artifactId: meta.generation, pageCount: meta.chunks };
}

async function artifactPage(deps, kind, payload, deadlineMs) {
  const key = artifactKey(deps, kind);
  const meta = await deps.storage.get(`${key}:meta`);
  if (!meta || meta.generation !== payload.artifactId || deps.nowMs() >= meta.expiresAt) {
    throw new InputError('artifact-unavailable', 'This file has expired or was superseded. Generate it again.');
  }
  const { index } = payload;
  if (!Number.isInteger(index) || index < 0 || index >= meta.chunks) throw new InputError('bad-artifact-page', 'Invalid file page');
  if (!(await checkPermission(deps, meta.access, deadlineMs))) {
    throw new InputError('access-denied', 'You no longer have access to all the content in this file.');
  }
  const content = await deps.storage.get(chunkKey(key, meta, index));
  if (typeof content !== 'string') throw new InputError('artifact-unavailable', 'This file was superseded. Generate it again.');
  return ok({ index, pageCount: meta.chunks, artifactId: meta.generation, encoding: 'base64',
    content: Buffer.from(content, 'utf8').toString('base64') });
}

const guarded = (deps, fn) => async (req = {}) => {
  try {
    const context = req.context || {};
    const d = requireAccess(deps, context);
    const tier = requireLicense(context, d.env, { nowMs: d.nowMs, offline: d.offline });
    const result = await fn(req.payload || {}, context, d, newBudget(d, SCAN_BUDGET_MS));
    return { ...result, tier };
  } catch (err) {
    // Let Forge display its first-use consent flow.
    if (err?.name === 'NEEDS_AUTHENTICATION_ERR') throw err;
    return fail(err);
  }
};

export function createResolverFunctions(deps = {}) {
  const base = resolveDeps(deps);
  const interactive = (fn) => guarded(base, fn);
  const scanSpace = interactive(async (payload, context, d, budget) => {
    const report = await runSpaceScan(d, context, { spaceKey: requireSpaceKey(payload.spaceKey), staleDays: staleDaysOf(payload.staleDays), budget });
    return ok({ scope: 'space', report: clientView(report) });
  });

  const scanSite = interactive(async (payload, context, d, budget) => {
    const { report, history } = await runSiteScan(d, context, { staleDays: staleDaysOf(payload.staleDays), budget });
    return ok({ scope: 'site', report: clientView(report), history });
  });

  const getPageHealth = interactive(async (payload, context, d, budget) => {
    const pageId = requirePageId(payload.pageId);
    const page = await requestJson(d, `/wiki/api/v2/pages/${pageId}`, budget.deadlineMs);
    const rawSpace = await requestJson(d, `/wiki/api/v2/spaces/${requirePageId(page.spaceId)}`, budget.deadlineMs);
    if (isPersonal(rawSpace)) throw new InputError('space-not-found', 'Personal spaces are outside the audit scope.');
    const space = spaceInfo(rawSpace);
    const { key: spaceKey } = space;
    const staleDays = staleDaysOf(payload.staleDays);
    let report = await cachedReport(d, `space:${spaceKey}`, budget.deadlineMs,
      (cached) => cached.perPage?.[pageId] && (!payload.staleDays || cached.options?.staleDays === staleDays));
    let source = 'stored';
    if (!report) {
      report = await runSpaceScan(d, context, { spaceKey, space, staleDays, budget });
      source = 'fresh';
    }
    const findings = report.findings.filter((f) => f.pageId === pageId);
    return ok({
      pageId, title: page.title, spaceKey, source, scannedAt: report.generatedAt, partial: !!report.partial,
      health: report.perPage[pageId] || null, findings: boundedList(findings, 100, 100_000),
      findingsTotal: findings.length, readinessScore: report.summary.readiness.score,
    });
  });

  const planBulkRewrite = interactive(async (payload, context, d, budget) => {
    const operations = payload.operations;
    if (!Array.isArray(operations) || !operations.length || operations.length > MAX_OPERATIONS || operations.some((op) => !op || typeof op !== 'object')) {
      throw new InputError('bad-operations', `Provide between 1 and ${MAX_OPERATIONS} operations`);
    }
    const scope = payload.scope || {};
    const keys = Array.isArray(scope.spaceKeys) ? scope.spaceKeys.map(requireSpaceKey) : scope.spaceKey ? [requireSpaceKey(scope.spaceKey)] : [];
    if (!keys.length || keys.length > 10) throw new InputError('bad-scope', 'Name between 1 and 10 spaces to plan against');
    const spaces = [];
    const pages = [];
    for (const key of [...new Set(keys)]) {
      const space = await getSpaceByKey(d, key, budget.deadlineMs);
      const loaded = await loadSpacePages(d, space, budget);
      if (loaded.partial) throw new InputError('partial-plan', 'Scan coverage was incomplete. Narrow the scope and try again.');
      spaces.push(space);
      pages.push(...loaded.pages);
    }
    const plan = planRewrite({ pages, spaces, operations, now: d.now(), siteHosts: hostsOf(context) });
    const info = { filename: 'linkguard-rollback.json', mimeType: 'application/json', format: 'json' };
    if (storedSize(plan) < 1_000_000) return ok({ partial: false, plan });
    const rollback = await createArtifact(d, 'rollback', toJson(plan.rollback), info, accessFootprint(spaces, pages));
    const { pages: details, summary, conflicts } = plan;
    const preview = boundedList(details.filter((page) => page.status === 'patch'), 20, 400_000, (page) => ({
      id: page.id, spaceKey: page.spaceKey, title: page.title, status: page.status, diff: page.diff.slice(0, 4000),
    }));
    return ok({ partial: false, plan: { summary, conflicts: boundedList(conflicts, 100, 100_000), pages: preview }, rollback });
  });

  const exportReport = interactive(async (payload, context, d, budget) => {
    const format = String(payload.format || '').toLowerCase();
    if (!Object.hasOwn(FORMATS, format)) throw new InputError('bad-format', 'format must be csv, markdown or json');
    const scope = payload.scope || {};
    const type = scope.type ?? 'site';
    if (type !== 'site' && type !== 'space') throw new InputError('bad-scope', 'Choose a site or space export.');
    const isSpace = type === 'space';
    const label = isSpace ? requireSpaceKey(scope.spaceKey) : 'site';
    const key = isSpace ? `space:${label}` : 'site';
    const staleDays = staleDaysOf(payload.staleDays);
    let report = await cachedReport(d, key, budget.deadlineMs, (cached) => !payload.staleDays || cached.options?.staleDays === staleDays);
    if (!report) {
      report = isSpace ? await runSpaceScan(d, context, { spaceKey: label, staleDays, budget })
        : (await runSiteScan(d, context, { staleDays, budget })).report;
    }
    const { access, ...data } = report;
    const [mimeType, ext] = FORMATS[format];
    const content = format === 'csv' ? findingsToCsv(data.findings)
      : format === 'markdown' ? toMarkdown(data, { title: `LinkGuard audit: ${label}`, maxRows: Infinity })
        : toJson(data);
    const date = data.generatedAt.slice(0, 10);
    return ok(await createArtifact(d, 'export', content, {
      format, mimeType, filename: `linkguard-${keyPart(label)}-${date}.${ext}`, partial: !!data.partial,
      partialReason: data.partialReason,
    }, access));
  });

  const getExportPage = interactive((payload, _context, d, budget) => artifactPage(d, 'export', payload, budget.deadlineMs));
  const getRollbackPage = interactive((payload, _context, d, budget) => artifactPage(d, 'rollback', payload, budget.deadlineMs));

  const getPageTeamworkContext = interactive(async (payload, context, d, budget) => {
    const pageId = requirePageId(payload.pageId);
    let spaceId = payload.spaceId !== undefined && payload.spaceId !== null && payload.spaceId !== ''
      ? requirePageId(payload.spaceId) : null;
    let spaceKey = null;
    let title = '';
    if (!spaceId) {
      const page = await requestJson(d, `/wiki/api/v2/pages/${pageId}`, budget.deadlineMs);
      const rawSpace = await requestJson(d, `/wiki/api/v2/spaces/${requirePageId(page.spaceId)}`, budget.deadlineMs);
      if (isPersonal(rawSpace)) throw new InputError('space-not-found', 'Personal spaces are outside the audit scope.');
      spaceId = requirePageId(rawSpace.id);
      spaceKey = rawSpace.key;
      title = page.title || '';
    }
    const teamworkGraph = await resolvePageTwgContext(d, context, pageId, spaceId);
    return ok({ pageId, spaceId, spaceKey, title, ...teamworkGraph });
  });

  const runScheduledAudit = async (event = {}, context = {}) => {
    try {
      const { report } = await runSiteScan(base, context, { staleDays: DEFAULT_STALE_DAYS, budget: newBudget(base, SCHEDULED_BUDGET_MS) });
      return ok({ scope: 'site', summary: snapshot(report, { partial: report.partial }) });
    } catch (err) { return fail(err); }
  };

  return {
    scanSpace, scanSite, getPageHealth, getPageTeamworkContext, planBulkRewrite,
    exportReport, getExportPage, getRollbackPage, runScheduledAudit,
  };
}

// ---------------------------------------------------------------------------
// Rovo Agent & MCP read-only action handlers
// ---------------------------------------------------------------------------

export function createRovoActionHandlers(deps = {}) {
  const base = resolveDeps(deps);
  const runAction = (fn) => async (payload = {}, context = {}) => {
    try {
      const safePayload = payload && typeof payload === 'object' ? payload : {};
      const safeContext = context && typeof context === 'object' ? context : {};
      assertNoSpoofedIdentity(safePayload);
      const d = requireAccess(base, safeContext);
      const tier = requireLicense(safeContext, d.env, { nowMs: d.nowMs, offline: d.offline });
      const actionContext = {
        ...safeContext,
        siteUrl: pickNonEmpty(safeContext.siteUrl, safeContext.extension?.siteUrl, safePayload.context?.confluence?.url, safePayload.context?.siteUrl),
        payloadCloudId: pickNonEmpty(safePayload.context?.cloudId),
      };
      const result = await fn(safePayload, actionContext, d, newBudget(d, SCAN_BUDGET_MS), tier);
      return capRovoResponse(result);
    } catch (err) {
      if (err?.name === 'NEEDS_AUTHENTICATION_ERR') throw err;
      return capRovoResponse(fail(err));
    }
  };

  const rovoAuditSpace = runAction(async (payload, context, d, budget, tier) => {
    const spaceKey = requireSpaceKey(pickNonEmpty(payload.spaceKey, payload.context?.confluence?.spaceKey));
    const staleDays = staleDaysOf(payload.staleDays);
    const report = await runSpaceScan(d, context, { spaceKey, staleDays, budget });
    const findings = boundedList(report.findings, 60, 55_000);
    return ok({
      action: 'audit-space-health', spaceKey, tier, staleDays,
      generatedAt: report.generatedAt, partial: !!report.partial, partialReason: report.partialReason,
      summary: report.summary, findings, findingsTotal: report.findings.length,
      truncated: findings.length < report.findings.length,
    });
  });

  const rovoInspectPage = runAction(async (payload, context, d, budget, tier) => {
    const pageId = requirePageId(pickNonEmpty(payload.pageId, payload.context?.confluence?.contentId, payload.context?.confluence?.pageId));
    const staleDays = staleDaysOf(payload.staleDays);
    const page = await requestJson(d, `/wiki/api/v2/pages/${pageId}`, budget.deadlineMs);
    const rawSpace = await requestJson(d, `/wiki/api/v2/spaces/${requirePageId(page.spaceId)}`, budget.deadlineMs);
    if (isPersonal(rawSpace)) throw new InputError('space-not-found', 'Personal spaces are outside the audit scope.');
    const space = spaceInfo(rawSpace);
    const { key: spaceKey } = space;
    let report = await cachedReport(d, `space:${spaceKey}`, budget.deadlineMs,
      (cached) => cached.perPage?.[pageId] && (!payload.staleDays || cached.options?.staleDays === staleDays));
    let source = 'stored';
    if (!report) {
      report = await runSpaceScan(d, context, { spaceKey, space, staleDays, budget });
      source = 'fresh';
    }
    const findings = report.findings.filter((f) => f.pageId === pageId);
    const health = report.perPage[pageId] || null;
    const teamworkGraph = await resolvePageTwgContext(d, context, pageId, space.id);
    const blastRadius = computeContextBlastRadius({
      page: { id: pageId, spaceKey, title: page.title }, health, findings, twgContext: teamworkGraph,
    });
    const shown = boundedList(findings, 50, 35_000);
    return ok({
      action: 'inspect-page-context', pageId, title: page.title, spaceKey, tier, source,
      scannedAt: report.generatedAt, partial: !!report.partial, partialReason: report.partialReason,
      readinessScore: report.summary.readiness.score, health,
      findings: shown, findingsTotal: findings.length, truncated: shown.length < findings.length,
      teamworkGraph, blastRadius,
    });
  });

  const rovoPlanLinkFix = runAction(async (payload, context, d, budget, tier) => {
    const opType = requireNonEmptyText(payload.operationType, 'bad-operation', 'operationType', 40);
    let op;
    let spaceKeys;
    if (opType === 'renameTitle') {
      const spaceKey = requireSpaceKey(pickNonEmpty(payload.spaceKey, payload.context?.confluence?.spaceKey));
      const from = requireNonEmptyText(payload.from, 'bad-from', 'from');
      const to = requireNonEmptyText(payload.to, 'bad-to', 'to');
      op = { op: 'renameTitle', spaceKey, from, to };
      spaceKeys = [spaceKey];
    } else if (opType === 'moveSpace') {
      const fromSpace = requireSpaceKey(pickNonEmpty(payload.from, payload.spaceKey, payload.context?.confluence?.spaceKey));
      const toSpace = requireSpaceKey(payload.to);
      const rawTitles = Array.isArray(payload.titles) ? payload.titles.map(String)
        : typeof payload.titles === 'string' && payload.titles.trim()
          ? payload.titles.split(/[\n,]/).map((t) => t.trim()).filter(Boolean)
          : undefined;
      op = { op: 'moveSpace', fromSpace, toSpace, ...(rawTitles && rawTitles.length ? { titles: rawTitles } : {}) };
      spaceKeys = [...new Set([fromSpace, toSpace])];
    } else if (opType === 'replaceUrlPrefix') {
      const spaceKey = requireSpaceKey(pickNonEmpty(payload.spaceKey, payload.context?.confluence?.spaceKey));
      const from = requireNonEmptyText(payload.from, 'bad-from', 'from');
      const to = requireNonEmptyText(payload.to, 'bad-to', 'to');
      op = { op: 'replaceUrlPrefix', from, to };
      spaceKeys = [spaceKey];
    } else {
      throw new InputError('bad-operation', 'operationType must be renameTitle, moveSpace, or replaceUrlPrefix');
    }
    const spaces = [];
    const pages = [];
    for (const key of spaceKeys) {
      const space = await getSpaceByKey(d, key, budget.deadlineMs);
      const loaded = await loadSpacePages(d, space, budget);
      if (loaded.partial) throw new InputError('partial-plan', 'Scan coverage was incomplete. Narrow the scope and try again.');
      spaces.push(space);
      pages.push(...loaded.pages);
    }
    const plan = planRewrite({ pages, spaces, operations: [op], now: d.now(), siteHosts: hostsOf(context) });
    const changed = plan.pages.filter((p) => p.status === 'patch');
    const preview = boundedList(changed, 15, 45_000, (page) => ({
      id: page.id, spaceKey: page.spaceKey, title: page.title, status: page.status,
      edits: page.edits.length, diff: page.diff.slice(0, 2000),
    }));
    const rollbackDigests = boundedList(plan.rollback.pages, 50, 20_000, (p) => ({
      id: p.id, spaceKey: p.spaceKey, title: p.title, beforeSha256: p.beforeSha256, afterSha256: p.afterSha256,
    }));
    return ok({
      action: 'plan-safe-link-fix', dryRun: true, tier, operation: op,
      summary: plan.summary, conflicts: boundedList(plan.conflicts, 30, 15_000),
      skipped: boundedList(plan.skipped, 30, 10_000),
      pages: preview, pagesTotal: changed.length, rollbackDigests,
      truncated: preview.length < changed.length,
    });
  });

  const rovoFindStaleOwners = runAction(async (payload, context, d, budget, tier) => {
    const spaceKey = requireSpaceKey(pickNonEmpty(payload.spaceKey, payload.context?.confluence?.spaceKey));
    const staleDays = staleDaysOf(payload.staleDays);
    const limit = rovoLimitOf(payload.limit, 5);
    const space = await getSpaceByKey(d, spaceKey, budget.deadlineMs);
    const report = await runSpaceScan(d, context, { spaceKey, space, staleDays, budget });
    const findingsByPage = new Map();
    for (const f of report.findings) {
      if (!findingsByPage.has(f.pageId)) findingsByPage.set(f.pageId, []);
      findingsByPage.get(f.pageId).push(f);
    }
    const preliminary = [];
    for (const [pageId, pageFindings] of findingsByPage.entries()) {
      const health = report.perPage[pageId] || {};
      const title = pageFindings[0]?.pageTitle || '';
      const baseBlast = computeContextBlastRadius({
        page: { id: pageId, spaceKey, title }, health, findings: pageFindings, twgContext: null,
      });
      if (baseBlast.baseDefectWeight > 0) preliminary.push({ pageId, title, health, pageFindings, baseBlast });
    }
    preliminary.sort((a, b) =>
      (b.baseBlast.blastRadiusScore - a.baseBlast.blastRadiusScore)
      || (b.baseBlast.highFindings - a.baseBlast.highFindings)
      || (a.title < b.title ? -1 : a.title > b.title ? 1 : a.pageId < b.pageId ? -1 : a.pageId > b.pageId ? 1 : 0));
    const candidates = preliminary.slice(0, limit);
    const enriched = await Promise.all(candidates.map(async (item) => {
      const twgContext = await resolvePageTwgContext(d, context, item.pageId, space.id);
      return computeContextBlastRadius({
        page: { id: item.pageId, spaceKey, title: item.title },
        health: item.health, findings: item.pageFindings, twgContext,
      });
    }));
    const rankedPages = rankBlastRadius(enriched);
    return ok({
      action: 'find-stale-doc-owners', spaceKey, tier, staleDays, limit,
      generatedAt: report.generatedAt, partial: !!report.partial, partialReason: report.partialReason,
      readinessScore: report.summary.readiness.score,
      totalDefectivePages: preliminary.length,
      rankedPages,
    });
  });

  return { rovoAuditSpace, rovoInspectPage, rovoPlanLinkFix, rovoFindStaleOwners };
}

// ---------------------------------------------------------------------------
// Forge entry points
// ---------------------------------------------------------------------------

export const RESOLVER_FUNCTION_NAMES = [
  'scanSpace', 'scanSite', 'getPageHealth', 'getPageTeamworkContext',
  'planBulkRewrite', 'exportReport', 'getExportPage', 'getRollbackPage',
];

async function loadResolverClass() {
  const mod = await import('@forge/resolver');
  return mod.default?.default ?? mod.default ?? mod.Resolver; // CommonJS arrives wrapped once more in the Forge runtime
}

/** Handler factory. `loadResolver` is injectable so tests can supply a stand-in Resolver class. */
export function createHandler(deps = {}, loadResolver = loadResolverClass) {
  const fns = createResolverFunctions(deps);
  let definitions = null;
  return async (req, context) => {
    if (!definitions) {
      const Resolver = await loadResolver();
      const resolver = new Resolver();
      for (const name of RESOLVER_FUNCTION_NAMES) resolver.define(name, fns[name]);
      definitions = resolver.getDefinitions();
    }
    return definitions(req, context);
  };
}

export const handler = createHandler();

const scheduled = createResolverFunctions();
export const runScheduledAudit = (event, context) => scheduled.runScheduledAudit(event, context);

const rovoHandlers = createRovoActionHandlers();
export const rovoAuditSpace = (payload, context) => rovoHandlers.rovoAuditSpace(payload, context);
export const rovoInspectPage = (payload, context) => rovoHandlers.rovoInspectPage(payload, context);
export const rovoPlanLinkFix = (payload, context) => rovoHandlers.rovoPlanLinkFix(payload, context);
export const rovoFindStaleOwners = (payload, context) => rovoHandlers.rovoFindStaleOwners(payload, context);
