// Deterministic bulk link-rewrite planner (dry run only).
//
// The planner never rewrites a document in place. It computes the smallest set
// of byte-range edits against the original storage-format text, refuses
// ambiguous or overlapping work, and emits a rollback manifest with SHA-256
// digests so an administrator can prove that applying and then reverting a plan
// restores the original bytes exactly.

import { parseStorage, escapeAttr, classifyUrl, rawIndexForDecodedLength } from './xhtml-parser.mjs';
import { normalizeTitle } from './graph-analyzer.mjs';
import { stableStringify } from './report-exporter.mjs';

export const PLAN_SCHEMA = 'linkguard.plan/1';
export const ROLLBACK_SCHEMA = 'linkguard.rollback/1';
const MAX_DIFF_CELLS = 4_000_000;

export class RollbackError extends Error {
  constructor(code, message) { super(message); this.name = 'RollbackError'; this.code = code; }
}

// SHA-256 digests. Node (and the Forge runtime) use `node:crypto`; a browser has
// no such module, so the offline demo falls back to the portable implementation
// below. Tests assert that both produce identical digests.
const K256 = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** Portable, synchronous SHA-256 of the UTF-8 encoding of `text`, as lowercase hex. */
export function sha256Portable(text) {
  const data = new TextEncoder().encode(text);
  const bitLen = data.length * 8;
  const padded = new Uint8Array(((data.length + 9 + 63) >> 6) << 6);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bitLen / 0x100000000));
  view.setUint32(padded.length - 4, bitLen >>> 0);
  const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const w = new Uint32Array(64);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K256[i] + w[i]) | 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      hh = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += hh;
  }
  return [...h].map((x) => x.toString(16).padStart(8, '0')).join('');
}

// Synchronous lookup (no top-level await, no static node: import) so the module
// also bundles to CommonJS and loads in a browser. Node 20.16+ and 22 provide it.
const nodeCrypto = typeof process !== 'undefined' && typeof process.getBuiltinModule === 'function'
  ? process.getBuiltinModule('node:crypto') : null;

export const sha256Backend = nodeCrypto ? 'node:crypto' : 'portable';

export function sha256(text) {
  return nodeCrypto ? nodeCrypto.createHash('sha256').update(text, 'utf8').digest('hex') : sha256Portable(text);
}

const str = (v) => (typeof v === 'string' ? v : '');

/** Encode `value` for the attribute `a`, honouring its original quote style. */
function escapeInQuote(quote, value) {
  const escaped = escapeAttr(value);
  return quote === "'" ? escaped.split("'").join('&apos;') : escaped;
}
function attrValue(a, value) {
  const escaped = escapeInQuote(a.quote, value);
  return a.quote ? escaped : `"${escaped}"`;
}
function cmp(a, b) { return a < b ? -1 : a > b ? 1 : 0; }

// ---------------------------------------------------------------------------
// Edits
// ---------------------------------------------------------------------------

/** Apply non-overlapping edits. Returns the new text and the edits that undo them. */
export function applyEdits(body, edits) {
  const sorted = [...edits].sort((a, b) => a.start - b.start || a.end - b.end);
  let out = '';
  let cursor = 0;
  let delta = 0;
  const reverse = [];
  for (const e of sorted) {
    if (e.start < cursor) throw new RangeError('applyEdits: overlapping edits');
    out += body.slice(cursor, e.start) + e.text;
    const afterStart = e.start + delta;
    reverse.push({ start: afterStart, end: afterStart + e.text.length, text: body.slice(e.start, e.end) });
    delta += e.text.length - (e.end - e.start);
    cursor = e.end;
  }
  out += body.slice(cursor);
  return { text: out, reverse };
}

/** Remove exact duplicates, then return the overlapping pairs (if any). */
function normalizeEdits(edits) {
  const seen = new Set();
  const unique = [];
  for (const e of edits) {
    const k = `${e.start}:${e.end}:${e.text}`;
    if (seen.has(k)) continue;
    seen.add(k);
    unique.push(e);
  }
  unique.sort((a, b) => a.start - b.start || a.end - b.end);
  const overlaps = [];
  for (let i = 1; i < unique.length; i++) {
    const a = unique[i - 1];
    const b = unique[i];
    if (b.start < a.end || b.start === a.start) overlaps.push([a, b]);
  }
  return { unique, overlaps };
}

// ---------------------------------------------------------------------------
// Unified diff (over tag-boundary "lines" so single-line bodies stay readable)
// ---------------------------------------------------------------------------

function toDiffLines(text) {
  const lines = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\n' || (c === '>' && text[i + 1] === '<')) {
      lines.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

function diffOps(a, b) {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const ops = [];
  for (let i = 0; i < pre; i++) ops.push([' ', a[i]]);
  const am = a.slice(pre, a.length - suf);
  const bm = b.slice(pre, b.length - suf);
  if (am.length * bm.length > MAX_DIFF_CELLS) {
    for (const l of am) ops.push(['-', l]);
    for (const l of bm) ops.push(['+', l]);
  } else {
    const n = am.length;
    const m = bm.length;
    const w = m + 1;
    const dp = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i * w + j] = am[i] === bm[j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (am[i] === bm[j]) { ops.push([' ', am[i]]); i++; j++; }
      else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) { ops.push(['-', am[i]]); i++; }
      else { ops.push(['+', bm[j]]); j++; }
    }
    while (i < n) ops.push(['-', am[i++]]);
    while (j < m) ops.push(['+', bm[j++]]);
  }
  for (let i = a.length - suf; i < a.length; i++) ops.push([' ', a[i]]);
  return ops;
}

export function unifiedDiff(before, after, { fromFile = 'before', toFile = 'after', context = 3 } = {}) {
  if (before === after) return '';
  const ops = diffOps(toDiffLines(before), toDiffLines(after));
  const changeIdx = [];
  ops.forEach((op, i) => { if (op[0] !== ' ') changeIdx.push(i); });
  if (!changeIdx.length) return '';
  const hunks = [];
  let hs = Math.max(0, changeIdx[0] - context);
  let he = Math.min(ops.length, changeIdx[0] + context + 1);
  for (let k = 1; k < changeIdx.length; k++) {
    const s = Math.max(0, changeIdx[k] - context);
    if (s <= he) he = Math.min(ops.length, changeIdx[k] + context + 1);
    else { hunks.push([hs, he]); hs = s; he = Math.min(ops.length, changeIdx[k] + context + 1); }
  }
  hunks.push([hs, he]);
  const lines = [`--- ${fromFile}`, `+++ ${toFile}`];
  for (const [s, e] of hunks) {
    let oldStart = 1; let newStart = 1;
    for (let i = 0; i < s; i++) { if (ops[i][0] !== '+') oldStart++; if (ops[i][0] !== '-') newStart++; }
    let oldLen = 0; let newLen = 0;
    const body = [];
    for (let i = s; i < e; i++) {
      const [t, l] = ops[i];
      if (t !== '+') oldLen++;
      if (t !== '-') newLen++;
      body.push(t + l.replace(/\n$/, ''));
    }
    lines.push(`@@ -${oldStart},${oldLen} +${newStart},${newLen} @@`, ...body);
  }
  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// Operation preparation
// ---------------------------------------------------------------------------

function pageRefs(links) {
  const out = [];
  for (const l of links) {
    if ((l.kind === 'page' || l.kind === 'attachment') && l.ref && l.ref.titleAttr) out.push(l);
  }
  return out;
}

function displayTitleSpan(raw) {
  const idx = raw.indexOf('/display/');
  if (idx === -1) return null;
  const keyStart = idx + 9;
  const keyEnd = raw.indexOf('/', keyStart);
  if (keyEnd === -1) return null;
  let end = raw.length;
  for (let i = keyEnd + 1; i < raw.length; i++) {
    if (raw[i] === '?' || raw[i] === '#') { end = i; break; }
  }
  return { keyStart, keyEnd, titleStart: keyEnd + 1, titleEnd: end };
}

function prepareRename(op, ctx) {
  const conflicts = [];
  const spaceKey = str(op.spaceKey).trim();
  const from = str(op.from);
  const to = str(op.to);
  if (!spaceKey || !from.trim() || !to.trim()) {
    conflicts.push({ code: 'invalid-operation', message: 'renameTitle needs spaceKey, from and to' });
    return { conflicts };
  }
  if (from === to) conflicts.push({ code: 'no-change', message: 'from and to are identical' });
  const sources = ctx.titleIndex(spaceKey, from);
  let mode = 'rename';
  if (sources.length > 1) {
    conflicts.push({ code: 'ambiguous-source', message: `"${from}" matches ${sources.length} pages in ${spaceKey}`, detail: { pageIds: sources.map((p) => p.id) } });
  } else if (sources.length === 1) {
    const clash = ctx.titleIndex(spaceKey, to).filter((p) => p.id !== sources[0].id);
    if (clash.length) conflicts.push({ code: 'target-title-exists', message: `"${to}" already exists in ${spaceKey}`, detail: { pageIds: clash.map((p) => p.id) } });
  } else {
    const destinations = ctx.titleIndex(spaceKey, to);
    if (destinations.length === 1) mode = 'repair';
    else if (destinations.length > 1) {
      conflicts.push({ code: 'ambiguous-destination', message: `"${to}" matches multiple pages in ${spaceKey}`,
        detail: { pageIds: destinations.map((p) => p.id) } });
    } else conflicts.push({ code: 'source-not-found', message: `Neither "${from}" nor "${to}" exists in ${spaceKey}` });
  }
  if (conflicts.length) return { conflicts };
  const normFrom = normalizeTitle(from);
  return {
    conflicts, mode,
    collect(page, parsed) {
      const edits = []; const skipped = [];
      for (const l of pageRefs(parsed.links)) {
        const eff = l.spaceKey || page.spaceKey;
        if (eff !== spaceKey || normalizeTitle(l.title) !== normFrom) continue;
        const a = l.ref.titleAttr;
        const text = attrValue(a, to);
        edits.push({ start: a.rawStart, end: a.rawEnd, text, reason: `renameTitle ${from} -> ${to}` });
      }
      for (const l of parsed.links) {
        if (l.kind !== 'href' || l.class !== 'internal-page' || !l.title || l.spaceKey !== spaceKey || !l.urlAttr) continue;
        if (normalizeTitle(l.title) !== normFrom) continue;
        const raw = page.body.slice(l.urlAttr.rawStart, l.urlAttr.rawEnd);
        const span = raw.indexOf('&') === -1 ? displayTitleSpan(raw) : null;
        if (!span) { skipped.push({ code: 'href-not-patchable', pageId: page.id, offset: l.start }); continue; }
        edits.push({
          start: l.urlAttr.rawStart + span.titleStart, end: l.urlAttr.rawStart + span.titleEnd,
          text: to.split(' ').map(encodeURIComponent).join('+'), reason: `renameTitle ${from} -> ${to}`,
        });
      }
      return { edits, skipped };
    },
  };
}

function prepareMove(op, ctx) {
  const conflicts = [];
  const fromSpace = str(op.fromSpace).trim();
  const toSpace = str(op.toSpace).trim();
  if (!fromSpace || !toSpace || fromSpace === toSpace) {
    conflicts.push({ code: 'invalid-operation', message: 'moveSpace needs two different space keys' });
    return { conflicts };
  }
  if (ctx.spaceKeys.size && !ctx.spaceKeys.has(toSpace)) {
    conflicts.push({ code: 'target-space-not-found', message: `Space ${toSpace} is not in the scanned set` });
    return { conflicts };
  }
  const moving = new Set();
  const wanted = Array.isArray(op.titles) && op.titles.length ? op.titles.map(String) : null;
  const candidates = [];
  if (wanted) {
    for (const t of wanted) {
      const found = ctx.titleIndex(fromSpace, t);
      if (found.length === 0) conflicts.push({ code: 'title-not-found', message: `"${t}" is not in ${fromSpace}` });
      else if (found.length > 1) conflicts.push({ code: 'ambiguous-source', message: `"${t}" matches ${found.length} pages in ${fromSpace}` });
      else candidates.push(found[0]);
    }
  } else {
    candidates.push(...ctx.pages.filter((p) => p.spaceKey === fromSpace));
  }
  const byTitle = new Map();
  let movingTitleCollision = false;
  for (const p of new Map(candidates.map((page) => [page.id, page])).values()) {
    const normalized = normalizeTitle(p.title);
    const duplicate = byTitle.get(normalized);
    if (duplicate) {
      movingTitleCollision = true;
      conflicts.push({ code: 'moving-title-collision', message: `Multiple moving pages match "${p.title}" in ${toSpace}`,
        detail: { pageIds: [duplicate.id, p.id] } });
    } else byTitle.set(normalized, p);
    const clash = ctx.titleIndex(toSpace, p.title);
    if (clash.length) conflicts.push({ code: 'title-exists-in-target', message: `"${p.title}" already exists in ${toSpace}`, detail: { pageId: p.id } });
    else moving.add(p.id);
  }
  if (moving.size === 0) {
    conflicts.push({ code: 'nothing-to-move', message: 'No page can be moved without a conflict' });
    return { conflicts };
  }
  if (movingTitleCollision) return { conflicts };
  const targetOf = (page, l) => {
    const eff = l.spaceKey || page.spaceKey;
    const list = ctx.titleIndex(eff, l.title);
    return list.find((p) => p.title === l.title) || list[0] || null;
  };
  return {
    conflicts, moving,
    collect(page, parsed) {
      const edits = []; const skipped = [];
      const isMoving = moving.has(page.id);
      for (const l of pageRefs(parsed.links)) {
        const target = targetOf(page, l);
        if (!target) continue;
        const targetMoves = moving.has(target.id);
        const ref = l.ref;
        if (ref.spaceAttr) {
          if (targetMoves && ref.spaceKey === fromSpace) {
            const a = ref.spaceAttr;
            edits.push({ start: a.rawStart, end: a.rawEnd, text: attrValue(a, toSpace), reason: `moveSpace ${fromSpace} -> ${toSpace}` });
          }
          continue;
        }
        let key = null;
        if (targetMoves && !isMoving && page.spaceKey === fromSpace) key = toSpace;
        else if (!targetMoves && isMoving && target.spaceKey === fromSpace) key = fromSpace;
        if (key === null) continue;
        const t = ref.titleAttr;
        if (!t.quote) { skipped.push({ code: 'unquoted-attribute', pageId: page.id, offset: l.start }); continue; }
        edits.push({ start: t.rawEnd + 1, end: t.rawEnd + 1, text: ` ri:space-key="${escapeAttr(key)}"`, reason: `moveSpace ${fromSpace} -> ${toSpace}` });
      }
      for (const l of parsed.links) {
        if (l.kind !== 'href' || l.class !== 'internal-page' || !l.urlAttr) continue;
        let moves = false;
        if (l.pageId) { const t = ctx.byId.get(l.pageId); moves = !!t && moving.has(t.id) && l.spaceKey === fromSpace; }
        else if (l.title && l.spaceKey === fromSpace) { const list = ctx.titleIndex(fromSpace, l.title); moves = list.length === 1 && moving.has(list[0].id); }
        if (!moves) continue;
        const raw = page.body.slice(l.urlAttr.rawStart, l.urlAttr.rawEnd);
        let rel = -1;
        const marker = l.pageId ? `/spaces/${fromSpace}/` : `/display/${fromSpace}/`;
        const at = raw.indexOf(marker);
        if (at !== -1) rel = at + marker.length - fromSpace.length - 1;
        if (rel === -1) { skipped.push({ code: 'href-not-patchable', pageId: page.id, offset: l.start }); continue; }
        edits.push({ start: l.urlAttr.rawStart + rel, end: l.urlAttr.rawStart + rel + fromSpace.length, text: escapeInQuote(l.urlAttr.quote, toSpace), reason: `moveSpace ${fromSpace} -> ${toSpace}` });
      }
      return { edits, skipped };
    },
  };
}

function preparePrefix(op) {
  const conflicts = [];
  const from = str(op.from);
  const to = str(op.to);
  if (!from) conflicts.push({ code: 'invalid-operation', message: 'replaceUrlPrefix needs a non-empty "from"' });
  else if (!(from.includes('://') || from.startsWith('/')) || from.length < 4) conflicts.push({ code: 'prefix-too-broad', message: 'The prefix must contain "://" or start with "/"' });
  if (from === to) conflicts.push({ code: 'no-change', message: 'from and to are identical' });
  if (to && classifyUrl(to).class === 'unsafe') conflicts.push({ code: 'unsafe-target-scheme', message: 'The replacement uses an unsafe URL scheme' });
  if (conflicts.length) return { conflicts };
  const endsClean = from.endsWith('/');
  return {
    conflicts,
    collect(page, parsed) {
      const edits = []; const skipped = [];
      for (const l of parsed.links) {
        if (l.kind !== 'href' || !l.urlAttr || !l.url.startsWith(from)) continue;
        const next = l.url[from.length];
        if (!(endsClean || next === undefined || next === '/' || next === '?' || next === '#')) {
          skipped.push({ code: 'prefix-not-at-boundary', pageId: page.id, offset: l.start, url: l.url });
          continue;
        }
        const raw = page.body.slice(l.urlAttr.rawStart, l.urlAttr.rawEnd);
        const idx = rawIndexForDecodedLength(raw, from.length);
        if (idx === -1) { skipped.push({ code: 'href-not-patchable', pageId: page.id, offset: l.start }); continue; }
        edits.push({ start: l.urlAttr.rawStart, end: l.urlAttr.rawStart + idx, text: escapeInQuote(l.urlAttr.quote, to), reason: `replaceUrlPrefix ${from} -> ${to}` });
      }
      return { edits, skipped };
    },
  };
}

// ---------------------------------------------------------------------------
// Planner
// ---------------------------------------------------------------------------

/**
 * Build a dry-run plan.
 * @param {object} input
 * @param {object[]} input.pages       {id,title,spaceKey,body,version?}
 * @param {object[]} [input.spaces]    {key}
 * @param {object[]} input.operations  renameTitle | moveSpace | replaceUrlPrefix
 * @param {string|Date} [input.now]
 * @param {string[]} [input.siteHosts]
 */
export function planRewrite(input) {
  const operations = Array.isArray(input.operations) ? input.operations : [];
  const nowIso = input.now ? new Date(input.now).toISOString() : new Date().toISOString();
  const siteHosts = input.siteHosts || [];
  const pages = [...(input.pages || [])]
    .map((p) => ({ id: String(p.id), title: String(p.title ?? ''), spaceKey: String(p.spaceKey), body: String(p.body ?? ''), version: p.version ?? null }))
    .sort((a, b) => cmp(a.spaceKey, b.spaceKey) || cmp(a.title, b.title) || cmp(a.id, b.id));
  const byId = new Map(pages.map((p) => [p.id, p]));
  const index = new Map();
  for (const p of pages) {
    const k = `${p.spaceKey}\u0000${normalizeTitle(p.title)}`;
    if (!index.has(k)) index.set(k, []);
    index.get(k).push(p);
  }
  const ctx = {
    pages, byId,
    spaceKeys: new Set((input.spaces || []).map((s) => String(s.key))),
    titleIndex: (space, title) => index.get(`${space}\u0000${normalizeTitle(title)}`) || [],
  };

  const conflicts = [];
  const skipped = [];
  const prepared = [];
  operations.forEach((op, i) => {
    const kind = op && op.op;
    let r;
    if (kind === 'renameTitle') r = prepareRename(op, ctx);
    else if (kind === 'moveSpace') r = prepareMove(op, ctx);
    else if (kind === 'replaceUrlPrefix') r = preparePrefix(op);
    else r = { conflicts: [{ code: 'unknown-operation', message: `Unknown operation "${kind}"` }] };
    for (const c of r.conflicts) conflicts.push({ ...c, operationIndex: i, op: kind || null });
    if (typeof r.collect === 'function') prepared.push({ index: i, kind, ...r });
  });

  const resultPages = [];
  let editsTotal = 0;
  let changed = 0;
  let refused = 0;
  const rollbackPages = [];
  for (const page of pages) {
    if (!prepared.length) break;
    const before = page.body;
    const parsed = parseStorage(before, { siteHosts });
    const collected = [];
    for (const p of prepared) {
      const { edits, skipped: sk } = p.collect(page, parsed);
      for (const e of edits) collected.push({ ...e, operationIndex: p.index });
      skipped.push(...sk);
    }
    if (!collected.length) continue;
    const { unique, overlaps } = normalizeEdits(collected);
    const beforeSha256 = sha256(before);
    const base = { id: page.id, spaceKey: page.spaceKey, title: page.title, version: page.version, beforeSha256 };
    if (overlaps.length) {
      refused += 1;
      conflicts.push({
        code: 'overlapping-edits', message: `Edits overlap on "${page.title}"; page left untouched`,
        pageId: page.id, detail: { ranges: overlaps.map(([a, b]) => [[a.start, a.end], [b.start, b.end]]) },
      });
      resultPages.push({ ...base, status: 'refused', edits: [], diff: '' });
      continue;
    }
    const { text: after, reverse } = applyEdits(before, unique);
    if (after === before) continue;
    const diagBefore = parsed.diagnostics.length;
    const diagAfter = parseStorage(after, { siteHosts }).diagnostics.length;
    if (diagAfter > diagBefore) {
      refused += 1;
      conflicts.push({ code: 'patch-breaks-markup', message: `Patch would introduce markup errors on "${page.title}"; page left untouched`, pageId: page.id });
      resultPages.push({ ...base, status: 'refused', edits: [], diff: '' });
      continue;
    }
    const afterSha256 = sha256(after);
    changed += 1;
    editsTotal += unique.length;
    resultPages.push({
      ...base, status: 'patch', afterSha256,
      edits: unique.map((e) => ({ start: e.start, end: e.end, old: before.slice(e.start, e.end), text: e.text, reason: e.reason })),
      diff: unifiedDiff(before, after, { fromFile: `${page.spaceKey}/${page.title} (before)`, toFile: `${page.spaceKey}/${page.title} (after)` }),
    });
    rollbackPages.push({ pageId: page.id, spaceKey: page.spaceKey, title: page.title, beforeSha256, afterSha256, reverse });
  }

  const normalizedOps = operations.map((o) => JSON.parse(stableStringify(o ?? null, 0)));
  return {
    schema: PLAN_SCHEMA,
    generatedAt: nowIso,
    operations: normalizedOps,
    summary: { pagesScanned: pages.length, pagesChanged: changed, pagesRefused: refused, edits: editsTotal, conflicts: conflicts.length, skipped: skipped.length },
    conflicts,
    skipped,
    pages: resultPages,
    rollback: {
      schema: ROLLBACK_SCHEMA,
      createdAt: nowIso,
      planDigest: sha256(stableStringify(normalizedOps, 0)),
      pages: rollbackPages,
    },
  };
}

/**
 * Apply a plan to current bodies. A page whose bytes no longer match the digest
 * recorded in the plan is refused instead of patched.
 * @returns {{bodies: Map<string,string>, refused: {pageId:string, code:string}[]}}
 */
export function applyPlan(plan, bodiesById) {
  const bodies = new Map();
  const refused = [];
  for (const page of plan.pages) {
    if (page.status !== 'patch') continue;
    const current = bodiesById instanceof Map ? bodiesById.get(page.id) : bodiesById[page.id];
    if (typeof current !== 'string') { refused.push({ pageId: page.id, code: 'page-missing' }); continue; }
    if (sha256(current) !== page.beforeSha256) { refused.push({ pageId: page.id, code: 'digest-mismatch' }); continue; }
    const { text } = applyEdits(current, page.edits.map((e) => ({ start: e.start, end: e.end, text: e.text })));
    if (sha256(text) !== page.afterSha256) { refused.push({ pageId: page.id, code: 'after-digest-mismatch' }); continue; }
    bodies.set(page.id, text);
  }
  return { bodies, refused };
}

/** Revert one page from its rollback entry. Throws RollbackError unless both digests match. */
export function rollbackBody(afterBody, entry) {
  if (sha256(afterBody) !== entry.afterSha256) {
    throw new RollbackError('digest-mismatch', `Page ${entry.pageId} changed since the plan was applied`);
  }
  const { text } = applyEdits(afterBody, entry.reverse);
  if (sha256(text) !== entry.beforeSha256) {
    throw new RollbackError('before-digest-mismatch', `Page ${entry.pageId} did not return to its original digest`);
  }
  return text;
}

export function rollbackAll(manifest, bodiesById) {
  const out = new Map();
  for (const entry of manifest.pages) {
    const current = bodiesById instanceof Map ? bodiesById.get(entry.pageId) : bodiesById[entry.pageId];
    out.set(entry.pageId, rollbackBody(current, entry));
  }
  return out;
}
