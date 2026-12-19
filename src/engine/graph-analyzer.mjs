// Directed multi-space page graph and documentation-health analysis.
//
// Input is plain data (spaces + pages with storage-format bodies), output is a
// deterministic report: the same input in any order yields the same bytes.
// Nothing here touches the network; link targets are resolved only against the
// pages that were handed in.

import { parseStorage, anchorKey, anchorNamesFor } from './xhtml-parser.mjs';

export const DEFAULT_STALE_DAYS = 180;
const DAY_MS = 86400000;
const MAX_REDIRECT_HOPS = 10;
const CRITICAL_LABELS = ['runbook', 'policy', 'security', 'compliance'];

/** Weights sum to 100. `zeroAt` is the affected-rate at which a component scores 0. */
export const READINESS_MODEL = Object.freeze([
  { key: 'brokenLinks', label: 'Broken internal links', weight: 25, zeroAt: 0.2 },
  { key: 'stalePages', label: 'Stale pages', weight: 25, zeroAt: 0.5 },
  { key: 'orphanPages', label: 'Orphan pages', weight: 15, zeroAt: 0.3 },
  { key: 'brokenAnchors', label: 'Broken anchors', weight: 10, zeroAt: 0.2 },
  { key: 'duplicateTitles', label: 'Duplicate titles', weight: 10, zeroAt: 0.15 },
  { key: 'unsafeLinks', label: 'Unsafe links', weight: 10, zeroAt: 0.02 },
  { key: 'deadEnds', label: 'Dead-end pages', weight: 5, zeroAt: 0.3 },
]);

const NOT_A_HEADING = /^(?:comment-\d+)?$/; // the address of a comment, or "#" alone (top of the page)
const MACRO_TARGET = /^@(?:self|parent|home|none)$/; // settings of the page tree macros, not titles

const TYPE_ORDER = [
  'broken-link', 'unverified-link', 'broken-anchor', 'redirect-cycle', 'unsafe-link', 'duplicate-title',
  'stale-page', 'orphan-page', 'dead-end-page',
];
const SEVERITY_RANK = { high: 0, medium: 1, low: 2 };

export function normalizeTitle(title) {
  return String(title ?? '').normalize('NFC').trim().split(/\s+/).join(' ').toLowerCase();
}

function cmp(a, b) { return a < b ? -1 : a > b ? 1 : 0; }

function bump(severity) { return severity === 'low' ? 'medium' : 'high'; }

function safeDecode(s) { try { return decodeURIComponent(s); } catch { return s; } }

/**
 * Turn component rates into the 0-100 readiness score with a full breakdown.
 * `counts` carries the raw numerators and denominators.
 */
export function computeReadiness(counts) {
  const pages = counts.pages || 0;
  const rates = {
    brokenLinks: (counts.brokenLinks || 0) / Math.max(1, counts.internalLinks || 0),
    brokenAnchors: (counts.brokenAnchors || 0) / Math.max(1, counts.anchorLinks || 0),
    orphanPages: (counts.orphanPages || 0) / Math.max(1, pages),
    stalePages: (counts.stalePages || 0) / Math.max(1, pages),
    duplicateTitles: (counts.pagesInDuplicateGroups || 0) / Math.max(1, pages),
    deadEnds: (counts.deadEnds || 0) / Math.max(1, pages),
    unsafeLinks: (counts.unsafeLinks || 0) / Math.max(1, counts.totalLinks || 0),
  };
  if (pages === 0) {
    return { score: 0, note: 'No pages to score', components: [] };
  }
  let total = 0;
  const components = READINESS_MODEL.map((m) => {
    const rate = rates[m.key];
    const subscore = 100 * (1 - Math.min(1, rate / m.zeroAt));
    const points = (m.weight * subscore) / 100;
    total += points;
    return {
      key: m.key, label: m.label, weight: m.weight, zeroAt: m.zeroAt,
      rate: Math.round(rate * 10000) / 10000,
      subscore: Math.round(subscore * 10) / 10,
      points: Math.round(points * 10) / 10,
    };
  });
  return { score: Math.max(0, Math.min(100, Math.round(total))), components };
}

function parseDate(value) {
  if (!value) return NaN;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : NaN;
}

/**
 * Analyze a set of spaces and pages.
 *
 * @param {object} input
 * @param {{key:string,name?:string,homepageId?:string}[]} input.spaces
 * @param {{id:string,title:string,spaceKey:string,body?:string,lastModified?:string,
 *          parentId?:string,labels?:string[],redirectTo?:object}[]} input.pages
 * @param {string|Date} input.now            reference time (ISO string or Date)
 * @param {number} [input.staleDays=180]
 * @param {string[]} [input.siteHosts]       hostnames that count as this site
 * @param {boolean} [input.cloud]             Confluence Cloud: judge heading jumps with more caution
 * A page with `archived: true` can be linked to, but is not itself audited or counted.
 * @param {boolean} [input.completeSite=true] true: a link to an unknown space is broken;
 *                                            false: it is "unverified"
 */
export function analyzeSite(input) {
  const staleDays = Number.isFinite(input.staleDays) ? input.staleDays : DEFAULT_STALE_DAYS;
  const nowMs = input.now instanceof Date ? input.now.getTime() : Date.parse(input.now);
  if (!Number.isFinite(nowMs)) throw new TypeError('analyzeSite: `now` must be a valid date');
  const completeSite = input.completeSite !== false;
  const completeSpaces = input.completeSpaces ? new Set(input.completeSpaces) : null;
  const unseenUnverified = input.unseenUnverified === true;
  const canVerifySpace = (key) => !key.startsWith('~') && !unseenUnverified && (!completeSpaces || completeSpaces.has(key));
  const siteHosts = input.siteHosts || [];

  const spaces = [...(input.spaces || [])]
    .map((s) => ({ key: String(s.key), name: s.name || String(s.key), homepageId: s.homepageId ? String(s.homepageId) : '' }))
    .sort((a, b) => cmp(a.key, b.key));
  const spaceByKey = new Map(spaces.map((s) => [s.key, s]));

  const seen = new Set();
  const pages = [];
  const archived = [];
  for (const p of [...(input.pages || [])].sort((a, b) => cmp(a.spaceKey, b.spaceKey) || cmp(a.title, b.title) || cmp(String(a.id), String(b.id)))) {
    const id = String(p.id);
    if (seen.has(id)) continue;
    seen.add(id);
    (p.archived === true ? archived : pages).push({
      id, title: String(p.title ?? ''), spaceKey: String(p.spaceKey), body: String(p.body ?? ''),
      lastModified: p.lastModified || '', parentId: p.parentId ? String(p.parentId) : '',
      labels: [...(p.labels || [])].map(String).sort(), redirectTo: p.redirectTo || null,
    });
  }

  const byId = new Map([...pages, ...archived].map((p) => [p.id, p]));
  const pageSpaceKeys = new Set(pages.map((p) => p.spaceKey));
  const byKeyTitle = new Map();
  for (const p of [...pages, ...archived]) {
    const k = `${p.spaceKey}\u0000${normalizeTitle(p.title)}`;
    if (!byKeyTitle.has(k)) byKeyTitle.set(k, []);
    byKeyTitle.get(k).push(p);
  }
  const lookup = (spaceKey, title) => {
    const list = byKeyTitle.get(`${spaceKey}\u0000${normalizeTitle(title)}`);
    if (!list) return null;
    return list.find((p) => p.title === title) || list[0];
  };

  // Redirect resolution (stub pages that point at another page).
  const redirectTarget = (page) => {
    const r = page.redirectTo;
    if (!r) return null;
    if (r.id) return byId.get(String(r.id)) || null;
    return lookup(r.spaceKey || page.spaceKey, r.title || '');
  };
  const followRedirects = (start) => {
    const path = [start.id];
    let cur = start;
    for (let hop = 0; hop < MAX_REDIRECT_HOPS; hop++) {
      if (!cur.redirectTo) return { page: cur, path };
      const nxt = redirectTarget(cur);
      if (!nxt) return { page: null, reason: 'redirect-target-missing', path };
      if (path.includes(nxt.id)) return { page: null, reason: 'redirect_cycle', path: path.slice(path.indexOf(nxt.id)) };
      path.push(nxt.id);
      cur = nxt;
    }
    return cur.redirectTo ? { page: null, reason: 'redirect_depth_exceeded', path } : { page: cur, path };
  };

  const parsedById = new Map();
  const anchorsById = new Map();
  for (const p of [...pages, ...archived]) {
    const parsed = parseStorage(p.body, { siteHosts });
    parsedById.set(p.id, parsed);
    anchorsById.set(p.id, new Set([...anchorNamesFor(parsed, p.title)].map(anchorKey)));
  }
  const hasAnchor = (page, name) => {
    const set = anchorsById.get(page.id);
    if (NOT_A_HEADING.test(name)) return true;
    const keys = [name, safeDecode(name), name.split('+').join(' ')].map(anchorKey);
    if (keys.some((k) => set.has(k))) return true;
    if (input.cloud !== true) return false;
    // Cloud also follows some names in another case or with an old page title in front, so there a
    // jump is only called dead when no similar heading exists.
    const loose = keys.map((k) => k.toLowerCase());
    return [...set].some((h) => { const s = h.toLowerCase(); return loose.some((k) => k === s || (s.length >= 4 && k.endsWith(s))); });
  };

  const findings = [];
  const addFinding = (f) => findings.push(f);
  const inbound = new Map(pages.map((p) => [p.id, new Set()]));
  const outbound = new Map(pages.map((p) => [p.id, new Set()]));
  const perPage = new Map(pages.map((p) => [p.id, {
    spaceKey: p.spaceKey, inbound: 0, outbound: 0, brokenLinks: 0, brokenAnchors: 0, unsafeLinks: 0,
    stale: false, staleDays: null, dateStatus: 'unavailable', unverifiedLinks: 0, orphan: false, deadEnd: false, duplicate: false,
  }]));
  const linkTotals = { total: 0, internal: 0, anchor: 0, external: 0, mailto: 0, unsafe: 0, unverified: 0, attachment: 0, other: 0 };
  let brokenLinks = 0;
  let brokenAnchors = 0;
  let internalChecked = 0;
  let anchorChecked = 0;
  let unsafeLinks = 0;

  const brokenLink = (src, link, reason, target) => {
    brokenLinks += 1;
    perPage.get(src.id).brokenLinks += 1;
    addFinding({
      type: 'broken-link', severity: 'high', spaceKey: src.spaceKey, pageId: src.id, pageTitle: src.title,
      message: `Link to ${target} cannot be resolved (${reason})`,
      detail: { reason, target, linkText: link.text || '', offset: link.start },
    });
  };
  const unverified = (src, link, reason, target) => {
    linkTotals.unverified += 1;
    internalChecked -= 1;
    perPage.get(src.id).unverifiedLinks += 1;
    addFinding({
      type: 'unverified-link', severity: 'low', spaceKey: src.spaceKey, pageId: src.id, pageTitle: src.title,
      message: `Link to ${target} could not be verified (${reason})`,
      detail: { reason, target, linkText: link.text || '', offset: link.start },
    });
  };
  const unresolvedRedirect = (src, link, result, target) => {
    const unknownTarget = result.reason === 'redirect-target-missing' && (!completeSite || unseenUnverified);
    if (unknownTarget || result.reason === 'redirect_depth_exceeded') unverified(src, link, result.reason, target);
    else brokenLink(src, link, result.reason === 'redirect_cycle' ? 'redirect-cycle' : result.reason, target);
  };
  const brokenAnchor = (src, link, targetPage, anchor, local) => {
    brokenAnchors += 1;
    perPage.get(src.id).brokenAnchors += 1;
    addFinding({
      type: 'broken-anchor', severity: 'medium', spaceKey: src.spaceKey, pageId: src.id, pageTitle: src.title,
      message: local
        ? `Anchor "#${anchor}" does not exist on this page`
        : `Anchor "#${anchor}" does not exist on "${targetPage.title}"`,
      detail: { anchor, targetPageId: targetPage.id, targetTitle: targetPage.title, offset: link.start },
    });
  };
  const edge = (src, target) => {
    if (src.id === target.id) return;
    outbound.get(src.id).add(target.id);
    if (inbound.has(target.id)) inbound.get(target.id).add(src.id);
  };

  // Resolve a page reference (space + title) and report problems.
  const resolvePageRef = (src, link, spaceKey, title) => {
    const targetLabel = `${spaceKey}:${title}`;
    if (!spaceByKey.has(spaceKey) && !pageSpaceKeys.has(spaceKey)) {
      if (completeSite && !spaceKey.startsWith('~') && !unseenUnverified) brokenLink(src, link, 'space-not-found', targetLabel);
      else unverified(src, link, 'outside-coverage', targetLabel);
      return null;
    }
    const direct = lookup(spaceKey, title);
    if (!direct) {
      if (canVerifySpace(spaceKey)) brokenLink(src, link, 'page-not-found', targetLabel);
      else unverified(src, link, 'outside-coverage', targetLabel);
      return null;
    }
    const followed = followRedirects(direct);
    if (!followed.page) { unresolvedRedirect(src, link, followed, targetLabel); return null; }
    return followed.page;
  };

  for (const src of pages) {
    const parsed = parsedById.get(src.id);
    for (const link of parsed.links) {
      linkTotals.total += 1;
      if (link.kind === 'page' && MACRO_TARGET.test(link.title)) { linkTotals.other += 1; continue; }
      if (link.kind === 'page' || link.kind === 'attachment') {
        if (link.kind === 'attachment' && !link.title) { linkTotals.attachment += 1; continue; }
        linkTotals.internal += 1; internalChecked += 1;
        const target = resolvePageRef(src, link, link.spaceKey || src.spaceKey, link.title);
        if (!target) continue;
        edge(src, target);
        if (link.kind === 'page' && link.anchor) {
          anchorChecked += 1;
          if (!hasAnchor(target, link.anchor)) brokenAnchor(src, link, target, link.anchor, false);
        }
      } else if (link.kind === 'anchor') {
        linkTotals.anchor += 1; anchorChecked += 1;
        if (!hasAnchor(src, link.anchor)) brokenAnchor(src, link, src, link.anchor, true);
      } else if (link.kind === 'href') {
        if (link.class === 'unsafe') {
          linkTotals.unsafe += 1; unsafeLinks += 1;
          perPage.get(src.id).unsafeLinks += 1;
          addFinding({
            type: 'unsafe-link', severity: 'high', spaceKey: src.spaceKey, pageId: src.id, pageTitle: src.title,
            message: `Link uses the unsafe "${link.scheme}:" scheme`,
            detail: { scheme: link.scheme, linkText: link.text || '', offset: link.start },
          });
        } else if (link.class === 'internal-page') {
          linkTotals.internal += 1; internalChecked += 1;
          let target = null;
          if (link.pageId) {
            const direct = byId.get(link.pageId);
            if (!direct) {
              const label = `page ${link.pageId}`;
              if (completeSite && !unseenUnverified) brokenLink(src, link, 'page-not-found', label);
              else unverified(src, link, 'outside-coverage', label);
              continue;
            }
            const f = followRedirects(direct);
            if (!f.page) { unresolvedRedirect(src, link, f, `page ${link.pageId}`); continue; }
            target = f.page;
          } else {
            target = resolvePageRef(src, link, link.spaceKey, link.title);
          }
          if (!target) continue;
          edge(src, target);
          if (link.anchor) {
            anchorChecked += 1;
            if (!hasAnchor(target, link.anchor)) brokenAnchor(src, link, target, link.anchor, false);
          }
        } else if (link.class === 'internal-space') {
          linkTotals.internal += 1; internalChecked += 1;
          if (!spaceByKey.has(link.spaceKey)) {
            if (completeSite && !link.spaceKey.startsWith('~') && !unseenUnverified) brokenLink(src, link, 'space-not-found', `space ${link.spaceKey}`);
            else unverified(src, link, 'outside-coverage', `space ${link.spaceKey}`);
          }
        } else if (link.class === 'anchor') {
          linkTotals.anchor += 1; anchorChecked += 1;
          if (!hasAnchor(src, link.anchor)) brokenAnchor(src, link, src, link.anchor, true);
        } else if (link.class === 'mailto') linkTotals.mailto += 1;
        else if (link.class === 'external') linkTotals.external += 1;
        else linkTotals.other += 1;
      } else linkTotals.other += 1;
    }
  }

  // Redirect cycles among stub pages.
  const cycleSeen = new Set();
  for (const p of pages) {
    if (!p.redirectTo) continue;
    const f = followRedirects(p);
    if (f.reason === 'redirect_cycle') {
      const members = [...new Set(f.path)].sort();
      const key = members.join('|');
      if (cycleSeen.has(key)) continue;
      cycleSeen.add(key);
      const first = byId.get(members[0]);
      addFinding({
        type: 'redirect-cycle', severity: 'high', spaceKey: first.spaceKey, pageId: first.id, pageTitle: first.title,
        message: `Redirect cycle across ${members.length} pages`,
        detail: { reason: 'redirect_cycle', pageIds: members, titles: members.map((id) => byId.get(id).title) },
      });
    }
  }

  // Orphans, dead ends, staleness.
  const homepageIds = new Set(spaces.map((s) => s.homepageId).filter(Boolean));
  let orphanPages = 0;
  let deadEnds = 0;
  let stalePages = 0;
  let unknownDates = 0;
  let futureDates = 0;
  for (const p of pages) {
    const pp = perPage.get(p.id);
    pp.inbound = inbound.get(p.id).size;
    pp.outbound = outbound.get(p.id).size;
    if (pp.inbound === 0 && !homepageIds.has(p.id)) {
      pp.orphan = true; orphanPages += 1;
      addFinding({
        type: 'orphan-page', severity: 'medium', spaceKey: p.spaceKey, pageId: p.id, pageTitle: p.title,
        message: 'No other page links here', detail: { parentId: p.parentId },
      });
    }
    if (pp.outbound === 0) {
      pp.deadEnd = true; deadEnds += 1;
      addFinding({
        type: 'dead-end-page', severity: 'low', spaceKey: p.spaceKey, pageId: p.id, pageTitle: p.title,
        message: 'Page links to no other page', detail: {},
      });
    }
    const t = parseDate(p.lastModified);
    if (!Number.isFinite(t)) { unknownDates += 1; continue; }
    if (t > nowMs) { pp.dateStatus = 'future'; futureDates += 1; continue; }
    pp.dateStatus = 'known';
    const ageDays = Math.floor((nowMs - t) / DAY_MS);
    pp.staleDays = ageDays;
    if (nowMs - t > staleDays * DAY_MS) {
      pp.stale = true; stalePages += 1;
      let severity = ageDays >= 365 ? 'medium' : 'low';
      const critical = p.labels.filter((l) => CRITICAL_LABELS.includes(l.toLowerCase()));
      if (critical.length) severity = bump(severity);
      addFinding({
        type: 'stale-page', severity, spaceKey: p.spaceKey, pageId: p.id, pageTitle: p.title,
        message: `Not updated for ${ageDays} days (threshold ${staleDays})`,
        detail: { ageDays, lastModified: p.lastModified, labels: p.labels },
      });
    }
  }

  // Duplicate and case-colliding titles.
  const groups = new Map();
  for (const p of pages) {
    const k = normalizeTitle(p.title);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(p);
  }
  let duplicateGroups = 0;
  let duplicateGroupsSameSpace = 0;
  let pagesInDuplicateGroups = 0;
  for (const [k, list] of [...groups.entries()].sort((a, b) => cmp(a[0], b[0]))) {
    if (list.length < 2) continue;
    duplicateGroups += 1;
    pagesInDuplicateGroups += list.length;
    const spaceCounts = new Map();
    for (const p of list) spaceCounts.set(p.spaceKey, (spaceCounts.get(p.spaceKey) || 0) + 1);
    const sameSpace = [...spaceCounts.values()].some((c) => c > 1);
    if (sameSpace) duplicateGroupsSameSpace += 1;
    for (const p of list) perPage.get(p.id).duplicate = true;
    const lead = list[0];
    const caseOnly = sameSpace && new Set(list.map((p) => p.title)).size > 1;
    addFinding({
      type: 'duplicate-title', severity: sameSpace ? 'high' : 'low', spaceKey: lead.spaceKey, pageId: lead.id, pageTitle: lead.title,
      message: sameSpace
        ? (caseOnly ? `Titles collide when case is ignored (${list.length} pages in one space)` : `Title used by ${list.length} pages in one space`)
        : `Same title in ${list.length} different spaces`,
      detail: {
        normalized: k, scope: sameSpace ? 'same-space' : 'cross-space', caseCollision: caseOnly,
        pages: list.map((p) => ({ id: p.id, spaceKey: p.spaceKey, title: p.title })),
      },
    });
  }

  findings.sort((a, b) =>
    TYPE_ORDER.indexOf(a.type) - TYPE_ORDER.indexOf(b.type)
    || SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]
    || cmp(a.spaceKey, b.spaceKey) || cmp(a.pageTitle, b.pageTitle) || cmp(a.pageId, b.pageId)
    || cmp(a.message, b.message) || ((a.detail.offset || 0) - (b.detail.offset || 0)));
  const counters = new Map();
  for (const f of findings) {
    const n = (counters.get(`${f.type}:${f.pageId}`) || 0) + 1;
    counters.set(`${f.type}:${f.pageId}`, n);
    f.id = `${f.type}:${f.pageId}:${n}`;
  }

  const readiness = computeReadiness({
    pages: pages.length, internalLinks: internalChecked, brokenLinks, anchorLinks: anchorChecked, brokenAnchors,
    orphanPages, stalePages, pagesInDuplicateGroups, deadEnds, unsafeLinks, totalLinks: linkTotals.total,
  });

  // Per-space rollup, scored with the same model.
  const spaceRows = spaces.map((s) => {
    const own = findings.filter((f) => f.spaceKey === s.key);
    const count = (t) => own.filter((f) => f.type === t).length;
    const spacePages = pages.filter((p) => p.spaceKey === s.key);
    let internal = 0; let anchorsN = 0; let total = 0;
    for (const p of spacePages) {
      for (const l of parsedById.get(p.id).links) {
        total += 1;
        if (l.kind === 'page' || (l.kind === 'attachment' && l.title)) internal += 1;
        if (l.kind === 'anchor' || (l.kind === 'page' && l.anchor)) anchorsN += 1;
        if (l.kind === 'href' && l.class === 'internal-page') { internal += 1; if (l.anchor) anchorsN += 1; }
        if (l.kind === 'href' && l.class === 'internal-space') internal += 1;
        if (l.kind === 'href' && l.class === 'anchor') anchorsN += 1;
      }
    }
    const unverifiedLinks = count('unverified-link');
    internal -= unverifiedLinks;
    const dupPages = spacePages.filter((p) => perPage.get(p.id).duplicate).length;
    const row = {
      key: s.key, name: s.name, pages: spacePages.length,
      brokenLinks: count('broken-link'), brokenAnchors: count('broken-anchor'), orphanPages: count('orphan-page'),
      stalePages: count('stale-page'), deadEnds: count('dead-end-page'), unsafeLinks: count('unsafe-link'),
      duplicatePages: dupPages, unverifiedLinks, internalLinks: internal, anchorLinks: anchorsN, totalLinks: total,
    };
    row.readinessScore = computeReadiness({
      pages: row.pages, internalLinks: internal, brokenLinks: row.brokenLinks, anchorLinks: anchorsN,
      brokenAnchors: row.brokenAnchors, orphanPages: row.orphanPages, stalePages: row.stalePages,
      pagesInDuplicateGroups: dupPages, deadEnds: row.deadEnds, unsafeLinks: row.unsafeLinks, totalLinks: total,
    }).score;
    return row;
  });

  const byType = {};
  for (const t of TYPE_ORDER) byType[t] = findings.filter((f) => f.type === t).length;

  const perPageObj = {};
  for (const p of pages) perPageObj[p.id] = perPage.get(p.id);

  return {
    schema: 'linkguard.analysis/1',
    generatedAt: new Date(nowMs).toISOString(),
    options: { staleDays, completeSite, siteHosts: [...siteHosts].sort() },
    summary: {
      pages: pages.length,
      spaces: spaces.length,
      links: linkTotals,
      brokenLinks,
      brokenAnchors,
      orphanPages,
      deadEnds,
      stalePages,
      unknownDates, futureDates,
      unsafeLinks,
      duplicateTitles: duplicateGroups,
      duplicateTitlesSameSpace: duplicateGroupsSameSpace,
      redirectCycles: byType['redirect-cycle'],
      readiness,
      byType,
      spacesDetail: spaceRows,
    },
    findings,
    perPage: perPageObj,
  };
}

/** Filter findings by type, severity, space and free text. Empty / 'all' values match everything. */
export function filterFindings(findings, filters = {}) {
  const want = (v) => v !== undefined && v !== null && v !== '' && v !== 'all';
  const q = want(filters.query) ? String(filters.query).toLowerCase() : '';
  return findings.filter((f) => {
    if (want(filters.type) && f.type !== filters.type) return false;
    if (want(filters.severity) && f.severity !== filters.severity) return false;
    if (want(filters.spaceKey) && f.spaceKey !== filters.spaceKey) return false;
    if (q && !(`${f.pageTitle} ${f.message} ${f.spaceKey}`.toLowerCase().includes(q))) return false;
    return true;
  });
}

/**
 * View of a site analysis restricted to one space. The link graph was built over the
 * whole site, so inbound counts and cross-space links stay accurate.
 */
export function sliceAnalysis(analysis, spaceKey) {
  const row = analysis.summary.spacesDetail.find((r) => r.key === spaceKey);
  if (!row) return null;
  const involved = (f) => f.spaceKey === spaceKey
    || (f.type === 'duplicate-title' && f.detail.pages.some((p) => p.spaceKey === spaceKey));
  const findings = analysis.findings.filter(involved);
  const perPage = {};
  for (const [id, v] of Object.entries(analysis.perPage)) if (v.spaceKey === spaceKey) perPage[id] = v;
  const readiness = computeReadiness({
    pages: row.pages, internalLinks: row.internalLinks, brokenLinks: row.brokenLinks, anchorLinks: row.anchorLinks,
    brokenAnchors: row.brokenAnchors, orphanPages: row.orphanPages, stalePages: row.stalePages,
    pagesInDuplicateGroups: row.duplicatePages, deadEnds: row.deadEnds, unsafeLinks: row.unsafeLinks, totalLinks: row.totalLinks,
  });
  const byType = {};
  for (const t of TYPE_ORDER) byType[t] = findings.filter((f) => f.type === t).length;
  return {
    ...analysis,
    summary: {
      ...analysis.summary,
      pages: row.pages, spaces: 1,
      links: { total: row.totalLinks, internal: row.internalLinks, anchor: row.anchorLinks, unverified: row.unverifiedLinks },
      brokenLinks: row.brokenLinks, brokenAnchors: row.brokenAnchors, orphanPages: row.orphanPages,
      deadEnds: row.deadEnds, stalePages: row.stalePages, unsafeLinks: row.unsafeLinks,
      duplicateTitles: byType['duplicate-title'], duplicateTitlesSameSpace: findings.filter((f) => f.type === 'duplicate-title' && f.detail.scope === 'same-space').length,
      redirectCycles: byType['redirect-cycle'], readiness, byType, spacesDetail: [row],
    },
    findings,
    perPage,
  };
}
