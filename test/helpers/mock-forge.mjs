// Offline stand-ins for the Confluence REST API and Forge app storage.

import { spaces as FIX_SPACES, pages as FIX_PAGES } from '../../demo/fixture.mjs';

const SPACE_IDS = { ENG: '10', HR: '20', SUP: '30' };

/**
 * Confluence v2 mock with cursor pagination and optional 429 injection.
 * @param {object} [o]
 * @param {number} [o.pageSize]    items per page (default 250; use a small value to force cursors)
 * @param {object[]} [o.spaces]
 * @param {object[]} [o.pages]
 * @param {(call:number, path:string)=>({status:number, retryAfter?:string}|null)} [o.inject]
 */
export function createMockConfluence(o = {}) {
  const spaces = (o.spaces || FIX_SPACES).map((s) => ({ ...s, id: SPACE_IDS[s.key] || String(100 + Math.abs([...s.key].reduce((a, c) => a + c.charCodeAt(0), 0))) }));
  const pages = o.pages || FIX_PAGES;
  const calls = [];
  const respond = (status, body, headers = {}) => ({
    status, ok: status >= 200 && status < 300, headers: new Headers(headers), json: async () => body,
  });
  const paginate = (all, url, base) => {
    const size = o.pageSize || Number(url.searchParams.get('limit')) || 250;
    const start = Number(url.searchParams.get('cursor') || 0);
    const slice = all.slice(start, start + size);
    const body = { results: slice, _links: {} };
    if (start + size < all.length) {
      const next = new URL(base, 'http://x');
      for (const [k, v] of url.searchParams) if (k !== 'cursor') next.searchParams.append(k, v);
      next.searchParams.set('cursor', String(start + size));
      body._links.next = `${next.pathname}${next.search}`;
    }
    return body;
  };
  const toApiPage = (p) => ({
    id: p.id, title: p.title, spaceId: SPACE_IDS[p.spaceKey], parentId: p.parentId || null,
    version: { number: 1, createdAt: p.lastModified }, body: { storage: { value: p.body } },
    labels: { results: (p.labels || []).map((name) => ({ name })) },
  });
  return {
    calls, spaces,
    async get(path) {
      calls.push(path);
      if (o.inject) { const r = o.inject(calls.length, path); if (r) return respond(r.status, {}, r.retryAfter ? { 'retry-after': r.retryAfter } : {}); }
      const url = new URL(path, 'https://site.example');
      const p = url.pathname;
      let m;
      if (p === '/wiki/api/v2/spaces') {
        const keys = url.searchParams.get('keys');
        const ids = url.searchParams.getAll('ids');
        const list = spaces.filter((s) => (!keys || s.key === keys) && (!ids.length || ids.includes(s.id)));
        return respond(200, paginate(list, url, p));
      }
      if ((m = p.match(/^\/wiki\/api\/v2\/spaces\/(\d+)\/pages$/))) {
        const space = spaces.find((s) => s.id === m[1]);
        return respond(200, paginate(pages.filter((x) => x.spaceKey === space.key).map(toApiPage), url, p));
      }
      if ((m = p.match(/^\/wiki\/api\/v2\/spaces\/(\d+)$/))) {
        const space = spaces.find((s) => s.id === m[1]);
        return space ? respond(200, space) : respond(404, {});
      }
      if (p === '/wiki/api/v2/pages') {
        const ids = url.searchParams.getAll('id');
        return respond(200, paginate(pages.filter((page) => !ids.length || ids.includes(page.id)).map(toApiPage), url, p));
      }
      if ((m = p.match(/^\/wiki\/api\/v2\/pages\/(\d+)$/))) {
        const page = pages.find((x) => x.id === m[1]);
        return page ? respond(200, toApiPage(page)) : respond(404, {});
      }
      return respond(404, {});
    },
  };
}

/** Forge-like storage: enforces the 240 KiB value limit and key format, records sizes. */
export function createMockStorage() {
  const map = new Map();
  const stats = { maxBytes: 0, sets: 0, deletes: 0 };
  return {
    map, stats,
    async get(key) { return map.has(key) ? JSON.parse(map.get(key)) : undefined; },
    async set(key, value) {
      if (!/^[a-zA-Z0-9:._\s\-#]{2,500}$/.test(key)) throw new Error(`Invalid storage key: ${key}`);
      const json = JSON.stringify(value);
      const bytes = Buffer.byteLength(json, 'utf8');
      if (bytes > 240 * 1024) throw new Error(`Storage value too large: ${bytes} bytes`);
      stats.maxBytes = Math.max(stats.maxBytes, bytes); stats.sets += 1;
      map.set(key, json);
    },
    async delete(key) { stats.deletes += 1; map.delete(key); },
  };
}

export const FIXED_NOW = new Date('2026-12-14T00:00:00Z');
export const noSleep = () => { const waits = []; const fn = async (ms) => { waits.push(ms); }; fn.waits = waits; return fn; };
