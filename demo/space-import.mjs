// Reads a visitor's own Confluence space from answers of Confluence's own REST interface that the
// visitor saved. Pure functions: no network. The page only builds the addresses; the visitor opens them.
const CLOUD = /^[a-z0-9-]+\.atlassian\.net$/i;
const ID = /^[0-9]{1,20}$/;

/** "acme.atlassian.net/wiki/spaces/ENG/..." or "wiki.example.org/confluence/display/ENG/..." -> space, or null. */
export function spaceFromAddress(input) {
  const text = String(input || '').trim();
  let url;
  try { url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`); } catch { return null; }
  if (!/^https?:$/.test(url.protocol) || !url.hostname || url.username || url.password) return null;
  const m = /^(.*?)\/(?:spaces|display)\/([^/]+)/.exec(url.pathname);
  let key = '';
  try { key = m ? decodeURIComponent(m[2]) : ''; } catch { return null; }
  if (!/^~?[A-Za-z0-9._:-]{1,255}$/.test(key)) return null;
  const cloud = CLOUD.test(url.hostname);
  return { kind: cloud ? 'cloud' : 'server', origin: url.origin, base: cloud ? `${url.origin}/wiki` : `${url.origin}${m[1]}`, host: url.hostname.toLowerCase(), key };
}

/** The first address to open. Confluence Cloud needs the space id first, so it takes one more step. */
export function firstAddress(space) {
  const key = encodeURIComponent(space.key);
  return space.kind === 'cloud' ? `${space.base}/api/v2/spaces?keys=${key}&limit=1`
    : `${space.base}/rest/api/content?spaceKey=${key}&type=page&status=current&expand=body.storage,version,space.homepage,ancestors&limit=100&start=0`;
}

export const emptyImport = (space) => ({ space, spaceId: '', name: space.key, homepageId: '', pages: new Map(), open: [firstAddress(space)], start: 0, done: false, files: 0 });

// The next address comes out of a saved file, so only an address on the same site is ever offered.
function nextAddress(state, next) {
  if (!next) return '';
  const { base, origin, kind } = state.space;
  const path = String(next);
  const href = /^https?:/i.test(path) ? path : kind === 'cloud' ? origin + path : base + path;
  const allowed = kind === 'cloud' ? `${base}/api/v2/spaces/${state.spaceId}/pages?` : `${base}/rest/api/content?`;
  if (!href.startsWith(allowed)) throw new Error('This file names a next address on another site, so it was not used.');
  return href;
}

/** Adds one saved answer. Returns a new state; throws an Error whose message can be shown as it is. */
export function addFile(state, text) {
  let data;
  try { data = JSON.parse(String(text).replace(/^\uFEFF/, '')); } catch { throw new Error('This file is not the saved answer: it is not JSON. If Confluence showed a sign-in page, sign in and open the address again. In Firefox use "Save" above the answer.'); }
  if (!data || !Array.isArray(data.results)) throw new Error(`This file is JSON, but not a list of pages.${data && data.message ? ` Confluence said: ${String(data.message).slice(0, 200)}` : ''}`);
  const s = { ...state, pages: new Map(state.pages), open: [...state.open], files: state.files + 1 };
  const { space } = s;
  if (space.kind === 'cloud' && !s.spaceId) {
    const found = data.results.find((r) => r && r.key === space.key);
    if (!found || !ID.test(String(found.id))) throw new Error(`Confluence did not name the space ${space.key} in this file. Check the space and that you may see it.`);
    s.spaceId = String(found.id); s.name = String(found.name || space.key); s.homepageId = found.homepageId ? String(found.homepageId) : '';
    s.open = [`${space.base}/api/v2/spaces/${s.spaceId}/pages?limit=250&body-format=storage&status=current&status=archived`];
    return s;
  }
  if (space.kind === 'server' && Number(data.start || 0) !== s.start) throw new Error('This is not the next part of the space. Open the address shown here.');
  for (const r of data.results) {
    const body = r && r.body && r.body.storage && r.body.storage.value;
    if (!r || !ID.test(String(r.id)) || typeof r.title !== 'string' || typeof body !== 'string') throw new Error('A page in this file has no text. Open the address shown here, not another one.');
    if (space.kind === 'cloud' ? String(r.spaceId) !== s.spaceId : !r.space || r.space.key !== space.key) throw new Error(`This file is not from the space ${space.key}.`);
    if (space.kind === 'server') { s.name = String(r.space.name || space.key); s.homepageId = String((r.space.homepage && r.space.homepage.id) || ''); }
    const parents = r.ancestors || [];
    if (s.pages.has(String(r.id))) throw new Error('These pages were already read. Open the address shown here.');
    s.pages.set(String(r.id), { id: String(r.id), spaceKey: space.key, title: r.title, body, archived: r.status === 'archived', lastModified: (r.version && (r.version.createdAt || r.version.when)) || '', parentId: String(r.parentId || (parents.length ? parents[parents.length - 1].id : '')) });
  }
  const next = nextAddress(s, data._links && data._links.next);
  s.open = next ? [next] : [];
  if (next) s.start = Number(new URL(next).searchParams.get('start') || 0); // pages the visitor may not see leave gaps, so this is not a count
  s.done = !next;
  return s;
}

/** Input for analyzeSite. Links into other spaces are not judged, because only this space was read. */
export function toSite(state, now) {
  return { spaces: [{ key: state.space.key, name: state.name, homepageId: state.homepageId }], pages: [...state.pages.values()], now, siteHosts: [state.space.host], completeSite: false, cloud: state.space.kind === 'cloud', completeSpaces: state.done ? [state.space.key] : [] };
}
