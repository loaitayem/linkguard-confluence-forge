// Confluence Storage Format (XHTML) link and anchor extractor.
//
// Zero dependencies. A single forward scanner tokenizes the document, so the
// running time is linear in the input length: there is no regular expression
// with nested quantifiers anywhere in this file, and every "find the end of
// this construct" lookup is bounded by a cached last-occurrence index.
//
// Offsets (start/end/rawStart/rawEnd) are UTF-16 indexes into the exact input
// string, so a planner can patch the original bytes without re-serializing.

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
  nbsp: ' ', copy: '©', reg: '®', trade: '™',
  ndash: '–', mdash: '—', hellip: '…', bull: '•',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  laquo: '«', raquo: '»', times: '×', middot: '·',
};

const MAX_ENTITY_LEN = 12;
const MAX_CAPTURE = 500;

function isDigit(c) { return c >= 48 && c <= 57; }
function isHex(c) { return isDigit(c) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102); }
function isAlpha(c) { return (c >= 65 && c <= 90) || (c >= 97 && c <= 122); }
function isSpace(c) { return c === 32 || c === 9 || c === 10 || c === 13 || c === 12; }
function isNameStart(c) { return isAlpha(c) || c === 95 || c === 58; }
function isNameChar(c) { return isAlpha(c) || isDigit(c) || c === 95 || c === 58 || c === 45 || c === 46; }

/**
 * Decode the entity starting at raw[amp] === '&'.
 * Returns { text, length } (length counts '&' and ';') or null.
 * Bounded lookahead: at most MAX_ENTITY_LEN characters are inspected.
 */
export function entityAt(raw, amp) {
  const limit = Math.min(raw.length, amp + MAX_ENTITY_LEN);
  let semi = -1;
  for (let j = amp + 1; j < limit; j++) {
    const c = raw.charCodeAt(j);
    if (c === 59) { semi = j; break; }
    if (!(isAlpha(c) || isDigit(c) || c === 35)) return null;
  }
  if (semi === -1 || semi === amp + 1) return null;
  const name = raw.slice(amp + 1, semi);
  const length = semi - amp + 1;
  if (name.charCodeAt(0) === 35) {
    let cp = NaN;
    const hex = name.charCodeAt(1) === 120 || name.charCodeAt(1) === 88;
    const digits = hex ? name.slice(2) : name.slice(1);
    if (digits.length === 0) return null;
    for (let k = 0; k < digits.length; k++) {
      const c = digits.charCodeAt(k);
      if (!(hex ? isHex(c) : isDigit(c))) return null;
    }
    cp = parseInt(digits, hex ? 16 : 10);
    if (!(cp > 0 && cp <= 0x10ffff) || (cp >= 0xd800 && cp <= 0xdfff)) {
      return { text: '�', length };
    }
    return { text: String.fromCodePoint(cp), length };
  }
  const text = NAMED_ENTITIES[name];
  return text === undefined ? null : { text, length };
}

/** Decode XML/HTML entities in one linear pass. Unknown entities stay verbatim. */
export function decodeEntities(raw) {
  if (raw.indexOf('&') === -1) return raw;
  let out = '';
  let i = 0;
  const n = raw.length;
  while (i < n) {
    const amp = raw.indexOf('&', i);
    if (amp === -1) { out += raw.slice(i); break; }
    out += raw.slice(i, amp);
    const ent = entityAt(raw, amp);
    if (ent) { out += ent.text; i = amp + ent.length; } else { out += '&'; i = amp + 1; }
  }
  return out;
}

/**
 * Raw index in `raw` that corresponds to `decodedLength` decoded UTF-16 units.
 * Returns -1 when that boundary falls inside a multi-unit entity.
 */
export function rawIndexForDecodedLength(raw, decodedLength) {
  let i = 0;
  let count = 0;
  while (i < raw.length && count < decodedLength) {
    if (raw.charCodeAt(i) === 38) {
      const ent = entityAt(raw, i);
      if (ent) { count += ent.text.length; i += ent.length; continue; }
    }
    count += 1;
    i += 1;
  }
  return count === decodedLength ? i : -1;
}

/** Escape text for use inside a double-quoted XML attribute value. */
export function escapeAttr(text) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '&') out += '&amp;';
    else if (ch === '<') out += '&lt;';
    else if (ch === '>') out += '&gt;';
    else if (ch === '"') out += '&quot;';
    else out += ch;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Tokenizer
// ---------------------------------------------------------------------------

function tokenize(src, diagnostics) {
  const n = src.length;
  const tokens = [];
  const lastGt = src.lastIndexOf('>');
  const lastDq = src.lastIndexOf('"');
  const lastSq = src.lastIndexOf("'");
  const lastComment = src.lastIndexOf('-->');
  const lastCdata = src.lastIndexOf(']]>');
  const lastPi = src.lastIndexOf('?>');
  const diag = (code, offset, message) => {
    if (diagnostics.length < 200) diagnostics.push({ code, offset, message });
  };

  let i = 0;
  let textStart = 0;
  const flushText = (upTo) => {
    if (upTo > textStart) tokens.push({ t: 'text', start: textStart, end: upTo });
  };

  while (i < n) {
    const lt = src.indexOf('<', i);
    if (lt === -1) break;
    const next = src.charCodeAt(lt + 1);

    if (next === 33 /* ! */) {
      if (src.startsWith('<!--', lt)) {
        flushText(lt);
        const from = lt + 4;
        const end = from <= lastComment ? src.indexOf('-->', from) : -1;
        if (end === -1) { diag('unterminated-comment', lt, 'Comment is never closed'); i = n; textStart = n; break; }
        i = end + 3; textStart = i; continue;
      }
      if (src.startsWith('<![CDATA[', lt)) {
        flushText(lt);
        const from = lt + 9;
        const end = from <= lastCdata ? src.indexOf(']]>', from) : -1;
        if (end === -1) {
          diag('unterminated-cdata', lt, 'CDATA section is never closed');
          tokens.push({ t: 'cdata', start: lt, end: n, dataStart: from, dataEnd: n });
          i = n; textStart = n; break;
        }
        tokens.push({ t: 'cdata', start: lt, end: end + 3, dataStart: from, dataEnd: end });
        i = end + 3; textStart = i; continue;
      }
      // DOCTYPE and other declarations: skip to '>'.
      flushText(lt);
      const gt = lt + 2 <= lastGt ? src.indexOf('>', lt + 2) : -1;
      if (gt === -1) { diag('unterminated-declaration', lt, 'Declaration is never closed'); i = n; textStart = n; break; }
      i = gt + 1; textStart = i; continue;
    }

    if (next === 63 /* ? */) {
      flushText(lt);
      const from = lt + 2;
      const end = from <= lastPi ? src.indexOf('?>', from) : -1;
      if (end === -1) { diag('unterminated-pi', lt, 'Processing instruction is never closed'); i = n; textStart = n; break; }
      i = end + 2; textStart = i; continue;
    }

    if (next === 47 /* / */) {
      let j = lt + 2;
      if (!isNameStart(src.charCodeAt(j))) { i = lt + 1; continue; }
      const nameStart = j;
      while (j < n && isNameChar(src.charCodeAt(j))) j++;
      const name = src.slice(nameStart, j).toLowerCase();
      const gt = j <= lastGt ? src.indexOf('>', j) : -1;
      if (gt === -1) { diag('unterminated-tag', lt, 'Closing tag is never closed'); i = lt + 1; continue; }
      flushText(lt);
      tokens.push({ t: 'close', name, start: lt, end: gt + 1 });
      i = gt + 1; textStart = i; continue;
    }

    if (!isNameStart(next)) { i = lt + 1; continue; } // stray '<' is plain text

    // Open or self-closing tag.
    let j = lt + 1;
    const nameStart = j;
    while (j < n && isNameChar(src.charCodeAt(j))) j++;
    const name = src.slice(nameStart, j).toLowerCase();
    const attrs = [];
    let result = null; // { self, end }
    let failed = false;
    while (true) {
      while (j < n && isSpace(src.charCodeAt(j))) j++;
      if (j >= n) { failed = true; break; }
      const c = src.charCodeAt(j);
      if (c === 62) { result = { self: false, end: j + 1 }; break; }
      if (c === 47) {
        if (src.charCodeAt(j + 1) === 62) { result = { self: true, end: j + 2 }; break; }
        j++; continue;
      }
      if (c === 60 || c === 34 || c === 39 || c === 61) { failed = true; break; }
      const an = j;
      while (j < n) {
        const d = src.charCodeAt(j);
        if (isSpace(d) || d === 61 || d === 62 || d === 47 || d === 60) break;
        j++;
      }
      const attrName = src.slice(an, j).toLowerCase();
      while (j < n && isSpace(src.charCodeAt(j))) j++;
      let value = '';
      let rawStart = j;
      let rawEnd = j;
      let quote = '';
      if (src.charCodeAt(j) === 61) {
        j++;
        while (j < n && isSpace(src.charCodeAt(j))) j++;
        const q = src.charCodeAt(j);
        if (q === 34 || q === 39) {
          const last = q === 34 ? lastDq : lastSq;
          const close = j + 1 <= last ? src.indexOf(q === 34 ? '"' : "'", j + 1) : -1;
          if (close === -1) { failed = true; break; }
          rawStart = j + 1; rawEnd = close; quote = q === 34 ? '"' : "'";
          j = close + 1;
        } else {
          const vs = j;
          while (j < n) {
            const d = src.charCodeAt(j);
            if (isSpace(d) || d === 62 || (d === 47 && src.charCodeAt(j + 1) === 62)) break;
            j++;
          }
          rawStart = vs; rawEnd = j;
        }
        value = decodeEntities(src.slice(rawStart, rawEnd));
      }
      attrs.push({ name: attrName, value, rawStart, rawEnd, quote });
    }
    if (failed || !result) {
      diag('malformed-tag', lt, 'Tag could not be parsed and was treated as text');
      i = lt + 1; continue;
    }
    flushText(lt);
    tokens.push({ t: result.self ? 'self' : 'open', name, attrs, start: lt, end: result.end });
    i = result.end; textStart = i;
  }
  flushText(n);
  return tokens;
}

// ---------------------------------------------------------------------------
// URL classification
// ---------------------------------------------------------------------------

const UNSAFE_SCHEMES = new Set(['javascript', 'data', 'vbscript', 'file', 'blob']);

function schemeOf(s) {
  const c0 = s.charCodeAt(0);
  if (!isAlpha(c0)) return '';
  for (let i = 1; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 58) return s.slice(0, i).toLowerCase();
    if (!(isAlpha(c) || isDigit(c) || c === 43 || c === 45 || c === 46)) return '';
  }
  return '';
}

/** Remove whitespace and control characters, as a browser does before reading a URL scheme. */
function squashForScheme(url) {
  let out = '';
  for (let i = 0; i < url.length; i++) {
    const c = url.charCodeAt(i);
    if (c > 32 && c !== 127 && !(c >= 0x80 && c <= 0x9f)) out += url[i];
  }
  return out;
}

function safeDecode(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

function parseQuery(q) {
  const out = {};
  for (const part of q.split('&')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    out[safeDecode(part.slice(0, eq))] = safeDecode(part.slice(eq + 1).split('+').join(' '));
  }
  return out;
}

function internalPathInfo(pathname, search) {
  // /wiki/spaces/KEY/pages/ID[/Title], /spaces/KEY/pages/ID[/Title]
  const parts = pathname.split('/').filter((p) => p.length > 0);
  let k = 0;
  if (parts[0] === 'wiki') k = 1;
  if (parts[k] === 'spaces' && parts[k + 2] === 'pages' && parts[k + 3] && /^\d+$/.test(parts[k + 3])) {
    return { spaceKey: safeDecode(parts[k + 1]), pageId: parts[k + 3] };
  }
  if (parts[k] === 'spaces' && parts[k + 2] === 'overview') {
    return { spaceKey: safeDecode(parts[k + 1]), space: true };
  }
  if (parts[k] === 'display' && parts[k + 1] && parts[k + 2]) {
    const title = safeDecode(parts.slice(k + 2).join('/').split('+').join(' '));
    return { spaceKey: safeDecode(parts[k + 1]), title };
  }
  if (parts[k] === 'pages' && parts[k + 1] === 'viewpage.action') {
    const id = parseQuery(search).pageId;
    if (id && /^\d+$/.test(id)) return { pageId: id };
  }
  return null;
}

/**
 * Classify a URL found in an href / ri:url value.
 * Returns { class, ... } where class is one of:
 * internal-page, internal-space, anchor, external, mailto, tel, unsafe, relative, empty.
 */
export function classifyUrl(rawUrl, options = {}) {
  const siteHosts = (options.siteHosts || []).map((h) => String(h).toLowerCase());
  const url = String(rawUrl).trim();
  if (url === '') return { class: 'empty' };
  const squashed = squashForScheme(url);
  const scheme = schemeOf(squashed);
  if (UNSAFE_SCHEMES.has(scheme)) return { class: 'unsafe', scheme };
  if (scheme === 'mailto') return { class: 'mailto', address: squashed.slice(7).split('?')[0] };
  if (scheme === 'tel') return { class: 'tel' };
  if (url.charCodeAt(0) === 35) return { class: 'anchor', anchor: safeDecode(url.slice(1)) };

  let host = null;
  let rest = url;
  if (scheme === 'http' || scheme === 'https' || url.startsWith('//')) {
    const afterSlashes = url.startsWith('//') ? url.slice(2) : url.slice(scheme.length + 3);
    let e = 0;
    while (e < afterSlashes.length && afterSlashes[e] !== '/' && afterSlashes[e] !== '?' && afterSlashes[e] !== '#') e++;
    host = afterSlashes.slice(0, e).toLowerCase();
    const at = host.lastIndexOf('@');
    if (at !== -1) host = host.slice(at + 1);
    const colon = host.indexOf(':');
    if (colon !== -1) host = host.slice(0, colon);
    rest = afterSlashes.slice(e);
  } else if (scheme !== '') {
    return { class: 'external', scheme };
  }

  const hashAt = rest.indexOf('#');
  const fragment = hashAt === -1 ? '' : safeDecode(rest.slice(hashAt + 1));
  const beforeHash = hashAt === -1 ? rest : rest.slice(0, hashAt);
  const qAt = beforeHash.indexOf('?');
  const pathname = qAt === -1 ? beforeHash : beforeHash.slice(0, qAt);
  const search = qAt === -1 ? '' : beforeHash.slice(qAt + 1);

  if (host !== null && !siteHosts.includes(host)) return { class: 'external', host };
  const info = internalPathInfo(pathname, search);
  if (info) {
    if (info.space) return { class: 'internal-space', spaceKey: info.spaceKey, absolute: host !== null };
    return { class: 'internal-page', ...info, anchor: fragment, absolute: host !== null };
  }
  if (host !== null) return { class: 'external', host };
  return { class: 'relative' };
}

// ---------------------------------------------------------------------------
// Structure pass
// ---------------------------------------------------------------------------

function attrOf(tok, name) {
  for (const a of tok.attrs) if (a.name === name) return a;
  return null;
}

function spanOf(a) {
  return a ? { value: a.value, rawStart: a.rawStart, rawEnd: a.rawEnd, quote: a.quote } : null;
}

function pageRefFrom(tok) {
  const title = attrOf(tok, 'ri:content-title');
  const space = attrOf(tok, 'ri:space-key');
  return {
    title: title ? title.value : '',
    spaceKey: space ? space.value : '',
    titleAttr: spanOf(title),
    spaceAttr: spanOf(space),
    tagStart: tok.start,
    tagEnd: tok.end,
  };
}

function addCapped(current, piece) {
  if (current.length >= MAX_CAPTURE) return current;
  return (current + piece).slice(0, MAX_CAPTURE);
}

/**
 * Parse a Confluence storage-format body.
 * @returns {{links:object[], anchors:object[], headings:object[], diagnostics:object[], stats:object}}
 */
export function parseStorage(input, options = {}) {
  const src = typeof input === 'string' ? input : '';
  const diagnostics = [];
  const tokens = tokenize(src, diagnostics);
  const links = [];
  const anchors = [];
  const headings = [];

  const linkFrames = []; // ac:link and ac:image frames
  const openLinkFrames = { 'ac:link': [], 'ac:image': [] };
  const pushLinkFrame = (frame) => {
    openLinkFrames[frame.form].push(linkFrames.length);
    linkFrames.push(frame);
  };
  const aFrames = [];
  const headingFrames = [];
  const macroFrames = [];
  let bodyDepth = 0; // inside ac:link-body / ac:plain-text-link-body of the top link frame
  let attachmentFrame = null;
  let paramDepth = 0; // inside an ac:parameter of an anchor macro
  let lastEnd = 0;

  const pushHref = (tok, attrName, form, text) => {
    const a = attrOf(tok, attrName);
    if (!a) return;
    const cls = classifyUrl(a.value, options);
    links.push({
      kind: 'href', form, url: a.value, text: text || '', ...cls,
      urlAttr: spanOf(a), start: tok.start, end: tok.end,
    });
  };

  const emitAcLink = (frame, end) => {
    const base = { form: frame.form, text: frame.body.trim(), start: frame.start, end };
    if (frame.attachment) {
      links.push({
        ...base, kind: 'attachment', filename: frame.attachment.filename,
        title: frame.attachment.page ? frame.attachment.page.title : '',
        spaceKey: frame.attachment.page ? frame.attachment.page.spaceKey : '',
        anchor: frame.anchor, ref: frame.attachment.page || null,
      });
    } else if (frame.url) {
      links.push({ ...base, kind: 'href', url: frame.url.value, ...classifyUrl(frame.url.value, options), urlAttr: frame.url });
    } else if (frame.page) {
      links.push({
        ...base, kind: 'page', title: frame.page.title, spaceKey: frame.page.spaceKey,
        anchor: frame.anchor, ref: frame.page,
      });
    } else if (frame.anchor) {
      links.push({ ...base, kind: 'anchor', anchor: frame.anchor });
    } else if (frame.form === 'ac:link') {
      links.push({ ...base, kind: 'other', anchor: '' });
    }
  };

  for (const tok of tokens) {
    lastEnd = tok.end;
    if (tok.t === 'text' || tok.t === 'cdata') {
      const text = tok.t === 'text'
        ? decodeEntities(src.slice(tok.start, tok.end))
        : src.slice(tok.dataStart, tok.dataEnd);
      if (bodyDepth > 0 && linkFrames.length > 0) {
        const f = linkFrames[linkFrames.length - 1];
        f.body = addCapped(f.body, text);
      }
      if (aFrames.length > 0) {
        const f = aFrames[aFrames.length - 1];
        f.text = addCapped(f.text, text);
      }
      if (headingFrames.length > 0) {
        const f = headingFrames[headingFrames.length - 1];
        f.text = addCapped(f.text, text);
      }
      if (paramDepth > 0 && macroFrames.length > 0) {
        const f = macroFrames[macroFrames.length - 1];
        if (f.isAnchor) f.name = addCapped(f.name, text);
      }
      continue;
    }

    const name = tok.name;

    if (tok.t === 'open' || tok.t === 'self') {
      const self = tok.t === 'self';

      // Any element may declare an anchor through id / name attributes.
      const idAttr = attrOf(tok, 'id');
      if (idAttr && idAttr.value) anchors.push({ name: idAttr.value, kind: 'id', start: tok.start });
      if (name === 'a') {
        const nameAttr = attrOf(tok, 'name');
        if (nameAttr && nameAttr.value) anchors.push({ name: nameAttr.value, kind: 'name', start: tok.start });
      }

      if (name === 'ac:link') {
        const anchorAttr = attrOf(tok, 'ac:anchor');
        const frame = {
          form: 'ac:link', start: tok.start, anchor: anchorAttr ? anchorAttr.value : '',
          page: null, attachment: null, url: null, body: '',
        };
        if (self) emitAcLink(frame, tok.end); else pushLinkFrame(frame);
      } else if (name === 'ac:image') {
        const frame = { form: 'ac:image', start: tok.start, anchor: '', page: null, attachment: null, url: null, body: '' };
        if (self) { /* an image without a source has nothing to check */ } else pushLinkFrame(frame);
      } else if (name === 'ri:page') {
        const ref = pageRefFrom(tok);
        const frame = linkFrames.length ? linkFrames[linkFrames.length - 1] : null;
        if (attachmentFrame) attachmentFrame.page = ref;
        else if (frame && frame.form === 'ac:link') frame.page = ref;
        else if (!frame) {
          links.push({
            kind: 'page', form: 'macro-parameter', title: ref.title, spaceKey: ref.spaceKey,
            anchor: '', text: '', ref, start: tok.start, end: tok.end,
          });
        }
      } else if (name === 'ri:attachment') {
        const fn = attrOf(tok, 'ri:filename');
        const att = { filename: fn ? fn.value : '', page: null };
        const frame = linkFrames.length ? linkFrames[linkFrames.length - 1] : null;
        if (frame) frame.attachment = att;
        if (!self) attachmentFrame = att;
      } else if (name === 'ri:url') {
        const v = attrOf(tok, 'ri:value');
        const frame = linkFrames.length ? linkFrames[linkFrames.length - 1] : null;
        if (v && frame) frame.url = spanOf(v);
        else if (v) pushHref(tok, 'ri:value', 'ri:url', '');
      } else if (name === 'ac:link-body' || name === 'ac:plain-text-link-body') {
        if (!self) bodyDepth++;
      } else if (name === 'a') {
        if (attrOf(tok, 'href')) {
          if (self) pushHref(tok, 'href', 'a', '');
          else aFrames.push({ tok, text: '' });
        }
      } else if (/^h[1-6]$/.test(name)) {
        if (!self) headingFrames.push({ level: Number(name[1]), start: tok.start, text: '', id: idAttr ? idAttr.value : '' });
      } else if (name === 'ac:structured-macro') {
        const macroName = attrOf(tok, 'ac:name');
        if (!self) macroFrames.push({ isAnchor: macroName && macroName.value === 'anchor', name: '', start: tok.start });
      } else if (name === 'ac:parameter') {
        if (!self && macroFrames.length && macroFrames[macroFrames.length - 1].isAnchor) paramDepth++;
      }
      continue;
    }

    // Closing tags
    if (name === 'ac:link' || name === 'ac:image') {
      const idx = openLinkFrames[name].at(-1);
      if (idx !== undefined) {
        const frame = linkFrames[idx];
        // Malformed intervening frames are discarded once. Unmatched closes do no search.
        while (linkFrames.length > idx) openLinkFrames[linkFrames.pop().form].pop();
        bodyDepth = 0;
        attachmentFrame = null;
        if (frame.form === 'ac:link') emitAcLink(frame, tok.end);
        else {
          if (frame.attachment) emitAcLink({ ...frame, form: 'ac:image' }, tok.end);
          else if (frame.url) emitAcLink(frame, tok.end);
        }
      }
    } else if (name === 'ri:attachment') {
      attachmentFrame = null;
    } else if (name === 'ac:link-body' || name === 'ac:plain-text-link-body') {
      if (bodyDepth > 0) bodyDepth--;
    } else if (name === 'a') {
      if (aFrames.length) {
        const f = aFrames.pop();
        pushHref(f.tok, 'href', 'a', f.text.trim());
      }
    } else if (/^h[1-6]$/.test(name)) {
      if (headingFrames.length) {
        const f = headingFrames.pop();
        headings.push({ level: f.level, text: f.text.trim(), id: f.id, start: f.start });
      }
    } else if (name === 'ac:parameter') {
      if (paramDepth > 0) paramDepth--;
    } else if (name === 'ac:structured-macro') {
      if (macroFrames.length) {
        const f = macroFrames.pop();
        if (f.isAnchor && f.name.trim()) anchors.push({ name: f.name.trim(), kind: 'macro', start: f.start });
        paramDepth = 0;
      }
    }
  }

  // Frames still open at end of input.
  for (const f of linkFrames) {
    diagnostics.push({ code: 'unclosed-' + f.form.replace(':', '-'), offset: f.start, message: `<${f.form}> is never closed` });
    if (f.form === 'ac:link') emitAcLink(f, lastEnd);
  }
  for (const f of aFrames) pushHref(f.tok, 'href', 'a', f.text.trim());
  for (const f of headingFrames) headings.push({ level: f.level, text: f.text.trim(), id: f.id, start: f.start });

  links.sort((a, b) => a.start - b.start || a.end - b.end);
  return { links, anchors, headings, diagnostics, stats: { length: src.length, tokens: tokens.length } };
}

/** Anchor names a page exposes, as Confluence resolves them. */
export function slugifyHeading(text) {
  let out = '';
  let pendingDash = false;
  for (const ch of text.trim()) {
    if (/\s/.test(ch)) { pendingDash = out.length > 0; continue; }
    if (pendingDash) { out += '-'; pendingDash = false; }
    out += ch;
  }
  return out;
}

/**
 * Confluence follows a heading jump in several spellings: "My-Heading" (Cloud), "MyHeading" and
 * "PageTitle-MyHeading" (Server, and old links that Cloud still follows). They differ only in spaces
 * and dashes, so names are compared without both. Upper and lower case do count.
 */
export const anchorKey = (name) => String(name).replace(/[\s-]+/g, '');

export function anchorNamesFor(parsed, pageTitle = '') {
  const names = new Set();
  for (const a of parsed.anchors) names.add(a.name);
  const titleSlug = slugifyHeading(pageTitle);
  const repeats = new Map();
  for (const h of parsed.headings) {
    if (h.id) names.add(h.id);
    if (!h.text) continue;
    const slug = slugifyHeading(h.text);
    names.add(slug);
    if (titleSlug) names.add(`${titleSlug}-${slug}`);
    const n = repeats.get(slug) || 0;
    repeats.set(slug, n + 1);
    if (n) names.add(`${slug}.${n}`); // the second "Notes" heading is Notes.1
  }
  return names;
}
