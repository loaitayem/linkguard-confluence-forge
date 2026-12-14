// Report exporters: RFC 4180 CSV (with spreadsheet formula-injection
// prefixing), a Markdown summary, and deterministic JSON.

const FORMULA_TRIGGERS = new Set(['=', '+', '-', '@', '\t', '\r', '\n', '＝', '＋', '－', '＠']);

/** Deterministic JSON: object keys sorted, arrays left in order. */
export function stableStringify(value, space = 2) {
  const seen = new WeakSet();
  const walk = (v) => {
    if (v === undefined) return null;
    if (v === null || typeof v !== 'object') return v;
    if (v instanceof Date) return v.toISOString();
    if (seen.has(v)) throw new TypeError('stableStringify: circular structure');
    seen.add(v);
    let out;
    if (Array.isArray(v)) out = v.map(walk);
    else {
      out = {};
      for (const k of Object.keys(v).sort()) {
        if (v[k] !== undefined && typeof v[k] !== 'function') out[k] = walk(v[k]);
      }
    }
    seen.delete(v);
    return out;
  };
  return JSON.stringify(walk(value), null, space);
}

/**
 * Prefix known formula markers with an apostrophe. Spreadsheet clients and
 * import modes differ, so this is a limited mitigation.
 */
export function neutralizeCell(value) {
  if (value === null || value === undefined) return '';
  let s;
  if (typeof value === 'string') s = value;
  else if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  else s = stableStringify(value, 0);
  if (s === '') return s;
  if (FORMULA_TRIGGERS.has(s[0])) return `'${s}`;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (/[^\S\t\r\n]/u.test(ch)) continue;
    return FORMULA_TRIGGERS.has(ch) ? `'${s}` : s;
  }
  return s;
}

function csvField(value) {
  const s = neutralizeCell(value);
  if (s.includes('"') || s.includes(',') || s.includes('\r') || s.includes('\n')) {
    return `"${s.split('"').join('""')}"`;
  }
  return s;
}

/** RFC 4180: CRLF line endings, a trailing CRLF, quotes doubled inside quoted fields. */
export function toCsv(rows, columns) {
  const cols = columns || (rows.length ? Object.keys(rows[0]) : []);
  const lines = [cols.map(csvField).join(',')];
  for (const row of rows) lines.push(cols.map((c) => csvField(row[c])).join(','));
  return lines.join('\r\n') + '\r\n';
}

export const FINDING_COLUMNS = ['severity', 'type', 'space', 'page_id', 'page_title', 'message', 'detail'];

export function findingRows(findings) {
  return findings.map((f) => ({
    severity: f.severity, type: f.type, space: f.spaceKey, page_id: f.pageId, page_title: f.pageTitle,
    message: f.message, detail: f.detail && Object.keys(f.detail).length ? stableStringify(f.detail, 0) : '',
  }));
}

export function findingsToCsv(findings) {
  return toCsv(findingRows(findings), FINDING_COLUMNS);
}

function mdCell(value) {
  let s = String(value ?? '');
  s = s.split('\\').join('\\\\');
  for (const ch of ['|', '[', ']', '`', '*', '_']) s = s.split(ch).join('\\' + ch);
  s = s.split('<').join('&lt;').split('>').join('&gt;');
  return s.split('\r').join(' ').split('\n').join(' ');
}

function mdTable(head, rows) {
  const lines = [`| ${head.map(mdCell).join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`];
  for (const r of rows) lines.push(`| ${r.map(mdCell).join(' | ')} |`);
  return lines.join('\n');
}

/** Human-readable summary of an analysis report. */
export function toMarkdown(analysis, { title = 'LinkGuard audit report', maxRows = 100 } = {}) {
  const s = analysis.summary;
  const out = [];
  out.push(`# ${mdCell(title)}`, '');
  out.push(`Generated: ${analysis.generatedAt}  `);
  if (analysis.partial) out.push(`Partial scan: ${mdCell(analysis.partialReason)}  `);
  out.push(`Pages: ${s.pages} in ${s.spaces} space(s). Stale threshold: ${analysis.options.staleDays} days.`, '');
  out.push(`## AI readiness score: ${s.readiness.score} / 100`, '');
  if (s.readiness.components.length) {
    out.push(mdTable(
      ['Component', 'Weight', 'Affected rate', 'Subscore', 'Points'],
      s.readiness.components.map((c) => [c.label, c.weight, `${(c.rate * 100).toFixed(1)}%`, c.subscore, c.points]),
    ), '');
  } else out.push(s.readiness.note || '', '');
  out.push('## Key numbers', '');
  out.push(mdTable(['Measure', 'Count'], [
    ['Broken internal links', s.brokenLinks],
    ['Broken anchors', s.brokenAnchors],
    ['Orphan pages', s.orphanPages],
    ['Stale pages', s.stalePages],
    ['Duplicate title groups', s.duplicateTitles],
    ['Dead-end pages', s.deadEnds],
    ['Unsafe links', s.unsafeLinks],
    ['Redirect cycles', s.redirectCycles],
  ]), '');
  if (s.spacesDetail && s.spacesDetail.length) {
    out.push('## By space', '');
    out.push(mdTable(
      ['Space', 'Pages', 'Readiness', 'Broken links', 'Broken anchors', 'Orphans', 'Stale'],
      s.spacesDetail.map((r) => [`${r.name} (${r.key})`, r.pages, r.readinessScore, r.brokenLinks, r.brokenAnchors, r.orphanPages, r.stalePages]),
    ), '');
  }
  const shown = analysis.findings.slice(0, maxRows);
  out.push(`## Findings (${shown.length} of ${analysis.findings.length})`, '');
  out.push(mdTable(
    ['Severity', 'Type', 'Space', 'Page', 'Message'],
    shown.map((f) => [f.severity, f.type, f.spaceKey, f.pageTitle, f.message]),
  ), '');
  return out.join('\n');
}

/** Deterministic JSON report. */
export function toJson(analysis) {
  return stableStringify(analysis, 2) + '\n';
}
