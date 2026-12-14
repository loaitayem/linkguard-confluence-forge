// Teamwork Graph Curated-Query context engine and deterministic Context Blast Radius.
// Pure zero-dependency ESM module: runs identically in Forge Node 22, offline tests,
// and browser demos when supplied with a `twgClient` or synthetic context fixtures.

const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CLOUD_ID_RE = /^[A-Za-z0-9-]{8,64}$/;
const NUMERIC_ID_RE = /^\d{1,20}$/;
const CONTROL_OR_GQL_RE = /[\x00-\x1f\x7f{}()[\]"'\\$`#:\/\s]/;

export class TwgValidationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'TwgValidationError';
    this.code = code;
  }
}

function assertSafeToken(raw, code, label, pattern) {
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    throw new TwgValidationError(code, `${label} must be a non-empty string`);
  }
  const value = String(raw);
  if (!value || PROTO_KEYS.has(value) || CONTROL_OR_GQL_RE.test(value) || !pattern.test(value)) {
    throw new TwgValidationError(code, `Invalid ${label}`);
  }
  return value;
}

export function validateCloudId(cloudId) {
  return assertSafeToken(cloudId, 'bad-cloud-id', 'Cloud ID', CLOUD_ID_RE);
}

export function validatePageId(pageId) {
  return assertSafeToken(pageId, 'bad-page-id', 'page ID', NUMERIC_ID_RE);
}

export function validateSpaceId(spaceId) {
  return assertSafeToken(spaceId, 'bad-space-id', 'space ID', NUMERIC_ID_RE);
}

export function buildPageAri(cloudId, pageId) {
  return `ari:cloud:confluence:${validateCloudId(cloudId)}:page/${validatePageId(pageId)}`;
}

export function buildSpaceAri(cloudId, spaceId) {
  return `ari:cloud:confluence:${validateCloudId(cloudId)}:space/${validateSpaceId(spaceId)}`;
}

/** Atlassian Teamwork Graph Curated GraphQL queries (read-only root Query fields). */
export const TWG_QUERIES = Object.freeze({
  pageOwners: `query LinkGuardPageOwners($pageAri: ID!) {
  confluencePageOwners(id: $pageAri, first: 10) {
    edges { node { __typename ... on AtlassianAccountUser { id name } } }
  }
}`,
  pageContributors: `query LinkGuardPageContributors($pageAri: ID!) {
  confluencePageContributors(id: $pageAri, first: 10) {
    edges { node { __typename ... on AtlassianAccountUser { id name } } }
  }
}`,
  pageCreator: `query LinkGuardPageCreator($pageAri: ID!) {
  confluencePageCreator(id: $pageAri, first: 5) {
    edges { node { __typename ... on AtlassianAccountUser { id name } } }
  }
}`,
  pageLinkedPages: `query LinkGuardPageLinkedPages($pageAri: ID!) {
  confluencePageLinkedConfluencePages(id: $pageAri, first: 25) {
    edges { node { __typename ... on ConfluencePage { id title } } }
  }
}`,
  spaceTeams: `query LinkGuardSpaceTeams($spaceAri: ID!) {
  atlassianTeamsBySpace(spaceAri: $spaceAri, first: 10) {
    edges { node { __typename ... on TeamV2 { id displayName } } }
  }
}`,
});

function cmp(a, b) { return a < b ? -1 : a > b ? 1 : 0; }

function safeString(value, maxLen = 200) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, maxLen);
}

function extractNodes(payload, field) {
  if (!payload || typeof payload !== 'object') return [];
  const root = payload.data && typeof payload.data === 'object' ? payload.data : payload;
  const container = Object.hasOwn(root, field) ? root[field] : undefined;
  if (!container) return [];
  if (Array.isArray(container)) return container.filter((n) => n && typeof n === 'object');
  if (Array.isArray(container.edges)) {
    return container.edges.map((e) => (e && typeof e === 'object' ? (e.node ?? e) : null)).filter((n) => n && typeof n === 'object');
  }
  if (Array.isArray(container.nodes)) return container.nodes.filter((n) => n && typeof n === 'object');
  if (typeof container === 'object' && (container.id || container.accountId || container.ari)) return [container];
  return [];
}

function dedupeUsers(nodes) {
  const map = new Map();
  for (const node of nodes) {
    const accountId = safeString(node.accountId || node.id || '', 128);
    const displayName = safeString(node.displayName || node.name || accountId, 160);
    const key = accountId || displayName;
    if (!key || PROTO_KEYS.has(key)) continue;
    const prev = map.get(key);
    if (!prev || (prev.displayName === prev.accountId && displayName !== accountId)) {
      map.set(key, { accountId: accountId || key, displayName: displayName || key });
    }
  }
  return [...map.values()].sort((a, b) => cmp(a.displayName, b.displayName) || cmp(a.accountId, b.accountId));
}

function dedupeLinkedPages(nodes) {
  const map = new Map();
  for (const node of nodes) {
    const ari = safeString(node.ari || (String(node.id || '').startsWith('ari:') ? node.id : ''), 200);
    const id = safeString(node.pageId || (node.id && !String(node.id).startsWith('ari:') ? String(node.id) : ari.split('/').pop() || ''), 64);
    const title = safeString(node.title || node.name || id || ari, 200);
    const spaceKey = safeString(node.spaceKey || '', 64);
    const key = id || ari || title;
    if (!key || PROTO_KEYS.has(key)) continue;
    if (!map.has(key)) map.set(key, { id, ari, title, spaceKey });
  }
  return [...map.values()].sort((a, b) => cmp(a.spaceKey, b.spaceKey) || cmp(a.title, b.title) || cmp(a.id, b.id));
}

function dedupeTeams(nodes) {
  const map = new Map();
  for (const node of nodes) {
    const id = safeString(node.id || node.ari || '', 200);
    const displayName = safeString(node.displayName || node.name || id, 160);
    const key = id || displayName;
    if (!key || PROTO_KEYS.has(key)) continue;
    if (!map.has(key)) map.set(key, { id: id || key, displayName: displayName || key });
  }
  return [...map.values()].sort((a, b) => cmp(a.displayName, b.displayName) || cmp(a.id, b.id));
}

function invokeTwgClient(twgClient, query, variables, signal) {
  if (typeof twgClient === 'function') return twgClient(query, variables, { signal });
  if (typeof twgClient.requestTeamworkGraph === 'function') return twgClient.requestTeamworkGraph(query, variables, { signal });
  if (typeof twgClient.query === 'function') return twgClient.query(query, variables, { signal });
  throw new Error('Unsupported Teamwork Graph client');
}

async function runSingleQuery(twgClient, query, variables, { signal, timeoutMs }) {
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) return { ok: false, reason: 'aborted' };
    signal.addEventListener('abort', onAbort, { once: true });
  }
  let timer;
  try {
    const work = Promise.resolve().then(async () => {
      const res = await invokeTwgClient(twgClient, query, variables, controller.signal);
      if (res && typeof res.json === 'function') {
        if (typeof res.status === 'number' && (res.status < 200 || res.status >= 300)) {
          return { ok: false, status: res.status, scopeBlocked: res.status === 401 || res.status === 403 };
        }
        return { ok: true, payload: await res.json() };
      }
      return { ok: true, payload: res };
    });
    const out = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? await Promise.race([
        work,
        new Promise((resolve) => {
          timer = setTimeout(() => {
            controller.abort();
            resolve({ ok: false, reason: 'timeout' });
          }, timeoutMs);
        }),
      ])
      : await work;
    return out;
  } catch (err) {
    return { ok: false, reason: err?.name === 'AbortError' ? 'timeout' : 'error', message: safeString(err?.message || 'Teamwork Graph query failed', 160) };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

function hasGraphQlScopeError(payload) {
  if (!payload || !Array.isArray(payload.errors) || !payload.errors.length) return false;
  return payload.errors.some((e) => /scope|permission|unauthoriz|forbidden|access/i.test(String(e?.message || e?.extensions?.code || '')));
}

/**
 * Fetch Teamwork Graph context for a single Confluence page (and optional space).
 * Never throws on missing scopes, query/schema errors, empty responses, or gateway timeouts:
 * fails closed with `twgStatus` set to 'ok' | 'query-error' | 'empty-or-scope-ungranted' | 'unavailable'.
 */
export async function fetchPageTeamworkContext({ cloudId, pageId, spaceId, twgClient, signal, timeoutMs = 4000 } = {}) {
  const pageAri = buildPageAri(cloudId, pageId);
  const spaceAri = spaceId !== undefined && spaceId !== null && spaceId !== '' ? buildSpaceAri(cloudId, spaceId) : null;

  if (!twgClient) {
    return {
      twgStatus: 'unavailable', pageAri, spaceAri,
      owners: [], contributors: [], creator: null, linkedPages: [], teams: [],
      warnings: ['Teamwork Graph client is unavailable in this environment.'],
    };
  }

  const jobs = [
    ['owners', 'confluencePageOwners', TWG_QUERIES.pageOwners, { pageAri }],
    ['contributors', 'confluencePageContributors', TWG_QUERIES.pageContributors, { pageAri }],
    ['creator', 'confluencePageCreator', TWG_QUERIES.pageCreator, { pageAri }],
    ['linkedPages', 'confluencePageLinkedConfluencePages', TWG_QUERIES.pageLinkedPages, { pageAri }],
  ];
  if (spaceAri) jobs.push(['teams', 'atlassianTeamsBySpace', TWG_QUERIES.spaceTeams, { spaceAri }]);

  const results = await Promise.all(jobs.map(async ([slot, field, query, variables]) => ({
    slot, field, ...(await runSingleQuery(twgClient, query, variables, { signal, timeoutMs })),
  })));

  let succeeded = 0;
  let scopeBlocked = false;
  let queryErrors = 0;
  const warnings = [];
  const extracted = { owners: [], contributors: [], creator: [], linkedPages: [], teams: [] };

  for (const r of results) {
    if (!r.ok) {
      if (r.scopeBlocked) scopeBlocked = true;
      warnings.push(`${r.field}: ${r.reason || `HTTP ${r.status}`}`);
      continue;
    }
    if (hasGraphQlScopeError(r.payload)) {
      scopeBlocked = true;
      warnings.push(`${r.field}: scope or permission denied`);
    } else if (Array.isArray(r.payload?.errors) && r.payload.errors.length) {
      queryErrors += 1;
      warnings.push(`${r.field}: ${safeString(r.payload.errors[0]?.message || 'GraphQL error', 120)}`);
    } else {
      succeeded += 1;
    }
    extracted[r.slot] = extractNodes(r.payload, r.field);
  }

  const owners = dedupeUsers(extracted.owners);
  const contributors = dedupeUsers(extracted.contributors);
  const creators = dedupeUsers(extracted.creator);
  const creator = creators[0] || null;
  const linkedPages = dedupeLinkedPages(extracted.linkedPages);
  const teams = dedupeTeams(extracted.teams);
  const totalEntities = owners.length + contributors.length + (creator ? 1 : 0) + linkedPages.length + teams.length;

  let twgStatus = 'unavailable';
  if (totalEntities > 0) {
    twgStatus = 'ok';
  } else if (queryErrors > 0 && !scopeBlocked) {
    twgStatus = 'query-error';
  } else if (succeeded > 0 || scopeBlocked) {
    twgStatus = 'empty-or-scope-ungranted';
  }

  return {
    twgStatus, pageAri, spaceAri,
    owners, contributors, creator, linkedPages, teams,
    warnings: warnings.slice(0, 10),
  };
}

/**
 * Deterministic Context Blast Radius calculation combining Confluence link-graph
 * defects with Teamwork Graph connectivity and ownership attribution.
 */
export function computeContextBlastRadius({ page = {}, health = {}, findings = [], twgContext = null } = {}) {
  const pageFindings = Array.isArray(findings) ? findings : [];
  const brokenLinks = Number(health?.brokenLinks ?? pageFindings.filter((f) => f.type === 'broken-link').length) || 0;
  const unsafeLinks = Number(health?.unsafeLinks ?? pageFindings.filter((f) => f.type === 'unsafe-link').length) || 0;
  const redirectCycles = pageFindings.filter((f) => f.type === 'redirect-cycle').length;
  const brokenAnchors = Number(health?.brokenAnchors ?? pageFindings.filter((f) => f.type === 'broken-anchor').length) || 0;
  const staleFinding = pageFindings.find((f) => f.type === 'stale-page');
  const staleWeight = staleFinding
    ? (staleFinding.severity === 'high' ? 20 : staleFinding.severity === 'medium' ? 12 : 6)
    : (health?.stale ? 12 : 0);
  const orphanWeight = (health?.orphan || pageFindings.some((f) => f.type === 'orphan-page')) ? 5 : 0;
  const duplicateWeight = (health?.duplicate || pageFindings.some((f) => f.type === 'duplicate-title')) ? 6 : 0;

  const baseDefectWeight = (brokenLinks * 15) + (unsafeLinks * 18) + (redirectCycles * 15)
    + (brokenAnchors * 8) + staleWeight + orphanWeight + duplicateWeight;

  const inboundLinks = Math.max(0, Number(health?.inbound ?? 0) || 0);
  const owners = Array.isArray(twgContext?.owners) ? twgContext.owners : [];
  const contributors = Array.isArray(twgContext?.contributors) ? twgContext.contributors : [];
  const teams = Array.isArray(twgContext?.teams) ? twgContext.teams : [];
  const linkedPages = Array.isArray(twgContext?.linkedPages) ? twgContext.linkedPages : [];
  const twgLinkedPages = linkedPages.length;
  const twgStatus = twgContext?.twgStatus || 'unavailable';

  const connectivityMultiplier = Math.round((1 + Math.min(3, (inboundLinks * 0.25) + (twgLinkedPages * 0.35))) * 100) / 100;
  const ownerGap = baseDefectWeight > 0 && owners.length === 0;
  const ownerGapBonus = ownerGap ? 10 : 0;
  const blastRadiusScore = baseDefectWeight === 0 ? 0 : Math.round((baseDefectWeight * connectivityMultiplier) + ownerGapBonus);
  const tier = blastRadiusScore >= 60 ? 'critical'
    : blastRadiusScore >= 30 ? 'high'
      : blastRadiusScore >= 12 ? 'medium'
        : blastRadiusScore > 0 ? 'low' : 'none';

  return {
    pageId: String(page.id || page.pageId || ''),
    spaceKey: String(page.spaceKey || health?.spaceKey || ''),
    pageTitle: String(page.title || page.pageTitle || ''),
    blastRadiusScore,
    tier,
    baseDefectWeight,
    connectivityMultiplier,
    ownerGap,
    ownerGapBonus,
    inboundLinks,
    twgLinkedPages,
    highFindings: pageFindings.filter((f) => f.severity === 'high').length,
    totalFindings: pageFindings.length,
    owners,
    contributors,
    creator: twgContext?.creator || null,
    teams,
    twgStatus,
  };
}

/** Deterministically rank blast-radius entries highest risk first. */
export function rankBlastRadius(entries) {
  return [...(entries || [])].sort((a, b) =>
    (b.blastRadiusScore - a.blastRadiusScore)
    || (b.highFindings - a.highFindings)
    || (b.totalFindings - a.totalFindings)
    || cmp(a.spaceKey, b.spaceKey)
    || cmp(a.pageTitle, b.pageTitle)
    || cmp(a.pageId, b.pageId));
}
