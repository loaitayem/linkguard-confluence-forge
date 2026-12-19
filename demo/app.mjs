// Offline demo: the real engine modules running against the sample site.
import { analyzeSite, sliceAnalysis, filterFindings } from '../src/engine/graph-analyzer.mjs';
import { planRewrite, applyPlan, rollbackAll } from '../src/engine/rewrite-planner.mjs';
import { findingsToCsv, toMarkdown, toJson } from '../src/engine/report-exporter.mjs';
import { computeContextBlastRadius, rankBlastRadius } from '../src/engine/twg-context.mjs';
import * as sample from './fixture.mjs';
import { spaceFromAddress, emptyImport, addFile, toSite } from './space-import.mjs';

const { demoOperations, teamworkGraphByPageId, demoRovoStarters } = sample;
const SAMPLE = { spaces: sample.spaces, pages: sample.pages, now: sample.AS_OF, siteHosts: sample.SITE_HOSTS };

const $ = (id) => document.getElementById(id);
function el(tag, attrs = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v; else if (k === 'text') node.textContent = v; else node.setAttribute(k, v);
  }
  for (const kid of kids) node.append(kid);
  return node;
}

let site = SAMPLE;
let own = null;
let original = new Map();
let bodies = new Map();
let analysis = null;
let lastPlan = null;
let applied = null;
let activeStarter = 0;

const FINDING_TYPES = ['all', 'broken-link', 'broken-anchor', 'orphan-page', 'stale-page', 'duplicate-title', 'dead-end-page', 'unsafe-link', 'redirect-cycle'];
const TABS = ['score', 'findings', 'rewrite', 'export', 'rovo'];

function currentPages() { return site.pages.map((p) => ({ ...p, body: bodies.get(p.id) })); }
function recompute() {
  analysis = analyzeSite({ ...site, pages: currentPages() });
  renderAll();
}
function scoped() {
  const key = $('scope').value;
  return key === 'all' ? analysis : sliceAnalysis(analysis, key);
}

function selectTab(name) {
  if (!TABS.includes(name)) return;
  for (const t of TABS) {
    const btn = $(`tab-${t}`);
    const panel = $(`panel-${t}`);
    const on = t === name;
    if (btn) btn.setAttribute('aria-selected', on ? 'true' : 'false');
    if (panel) panel.hidden = !on;
  }
}

function renderKpis(view) {
  const s = view.summary;
  const cards = [
    ['readiness', 'Rovo / AI readiness', `${s.readiness.score}`, s.readiness.score >= 80 ? 'good' : s.readiness.score >= 50 ? 'warn' : 'bad', ' / 100'],
    ['broken-links', 'Broken internal links', s.brokenLinks, s.brokenLinks ? 'bad' : 'good', ''],
    ['broken-anchors', 'Broken anchors', s.brokenAnchors, s.brokenAnchors ? 'bad' : 'good', ''],
    ['orphans', 'Orphan pages', s.orphanPages, s.orphanPages ? 'warn' : 'good', ''],
    ['stale', `Stale pages > ${view.options.staleDays}d`, s.stalePages, s.stalePages ? 'warn' : 'good', ''],
    ['duplicates', 'Duplicate titles', s.duplicateTitles, s.duplicateTitles ? 'warn' : 'good', ''],
  ];
  const box = $('kpis');
  box.replaceChildren(...cards.map(([id, label, value, tone, suffix]) => {
    const card = el('div', { class: `kpi ${tone}`, 'data-testid': `kpi-${id}` },
      el('div', { class: 'label', text: label }),
      el('div', { class: 'kpi-value', text: String(value) }));
    if (suffix) card.querySelector('.kpi-value').append(el('span', { class: 'label', text: suffix }));
    return card;
  }));
}

function renderScore(view) {
  const t = $('score-table');
  const head = el('tr', {}, ...['Component', 'Weight', 'Affected rate', 'Subscore', 'Points'].map((h) => el('th', { text: h })));
  const rows = view.summary.readiness.components.map((c) => el('tr', {},
    el('td', { text: c.label }), el('td', { text: String(c.weight) }), el('td', { text: `${(c.rate * 100).toFixed(1)}%` }),
    el('td', { text: String(c.subscore) }), el('td', { text: String(c.points) })));
  t.replaceChildren(head, ...rows);
}

function renderFindings(view) {
  const filters = { type: $('f-type').value, severity: $('f-severity').value, query: $('f-query').value };
  const list = filterFindings(view.findings, filters);
  $('findings-count').textContent = `${list.length} of ${view.findings.length}`;
  const head = el('tr', {}, ...['Severity', 'Type', 'Space', 'Page', 'Detail'].map((h) => el('th', { text: h })));
  const rows = list.slice(0, 300).map((f) => el('tr', { 'data-testid': 'finding-row' },
    el('td', {}, el('span', { class: `sev ${f.severity}`, text: f.severity })),
    el('td', { text: f.type }), el('td', { text: f.spaceKey }), el('td', { text: f.pageTitle }), el('td', { text: f.message })));
  $('findings-table').replaceChildren(head, ...rows);
}

function computeDemoBlastRadius(view) {
  const byPage = new Map();
  for (const f of view.findings) {
    if (!byPage.has(f.pageId)) byPage.set(f.pageId, []);
    byPage.get(f.pageId).push(f);
  }
  const entries = [];
  for (const [pageId, findings] of byPage.entries()) {
    const first = findings[0];
    const health = view.perPage?.[pageId] || {};
    const twgContext = (site === SAMPLE && teamworkGraphByPageId[pageId]) || { twgStatus: 'empty-or-scope-ungranted', owners: [], contributors: [], teams: [], linkedPages: [] };
    const row = computeContextBlastRadius({
      page: { id: pageId, spaceKey: first.spaceKey, title: first.pageTitle },
      health, findings, twgContext,
    });
    if (row.baseDefectWeight > 0) entries.push(row);
  }
  return rankBlastRadius(entries).slice(0, 10);
}

function renderRovoPreview(view, ranked) {
  const top = ranked[0];
  const prompt = demoRovoStarters[activeStarter] || demoRovoStarters[0];
  const lines = [
    `Agent: LinkGuard Steward (skill: linkguard-triage-playbook, actionVerb: GET)`,
    `Prompt: "${prompt}"`,
    `Space readiness: ${view.summary.readiness.score}/100 (${view.summary.brokenLinks} broken links, ${view.summary.stalePages} stale pages, ${view.summary.orphanPages} orphans)`,
  ];
  if (top) {
    const owners = top.owners.length ? top.owners.map((o) => o.displayName).join(', ') : 'Unowned (owner-gap +10)';
    const teams = top.teams.length ? top.teams.map((t) => t.displayName).join(', ') : 'None resolved';
    lines.push(`Highest blast-radius page: ${top.spaceKey} / ${top.pageTitle} (score ${top.blastRadiusScore}, tier ${top.tier})`);
    lines.push(`Teamwork Graph attribution: owners=[${owners}] | teams=[${teams}] | TWG linked=${top.twgLinkedPages} | status=${top.twgStatus}`);
  }
  lines.push(`Safety: read-only dry run; zero pages modified; zero data leaves Atlassian Cloud.`);
  $('rovo-preview').textContent = lines.join('\n');
}

function renderRovoAndTwg(view) {
  const ranked = computeDemoBlastRadius(view);
  const head = el('tr', {}, ...['Blast radius', 'Page', 'Findings', 'Owners', 'Teams', 'TWG linked', 'TWG status'].map((h) => el('th', { text: h })));
  const rows = ranked.map((r) => el('tr', { 'data-testid': 'twg-row' },
    el('td', {}, el('span', { class: `sev ${r.tier === 'critical' || r.tier === 'high' ? 'high' : 'medium'}`, text: `${r.blastRadiusScore} ${r.tier}` })),
    el('td', { text: `${r.spaceKey} / ${r.pageTitle}` }),
    el('td', { text: `${r.totalFindings} (${r.highFindings} high)` }),
    el('td', { text: r.owners.length ? r.owners.map((o) => o.displayName).join(', ') : 'Unowned' }),
    el('td', { text: r.teams.length ? r.teams.map((t) => t.displayName).join(', ') : 'None resolved' }),
    el('td', { text: String(r.twgLinkedPages) }),
    el('td', { text: r.twgStatus })));
  $('twg-table').replaceChildren(head, ...rows);
  renderRovoPreview(view, ranked);
  $('mcp-endpoint').textContent = `https://mcp.atlassian.com/forge/<appId>\nTools: audit-space-health, inspect-page-context, plan-safe-link-fix, find-stale-doc-owners`;
}

function renderAll() {
  const view = scoped();
  $('asof').textContent = `${site === SAMPLE ? `Sample data as of ${site.now.slice(0, 10)}` : `Your space ${site.spaces[0].name} (${site.spaces[0].key})`}. ${analysis.summary.pages} pages, ${analysis.summary.spaces} spaces.`;
  renderKpis(view); renderScore(view); renderFindings(view); renderRovoAndTwg(view);
}

// ------------------------------------------------------------------ rewrite
const FIELDS = {
  renameTitle: [['spaceKey', 'Space key'], ['from', 'Current title'], ['to', 'New title']],
  repairTitle: [['spaceKey', 'Space key'], ['from', 'Old (missing) title'], ['to', 'Existing page title']],
  moveSpace: [['fromSpace', 'From space'], ['toSpace', 'To space'], ['titles', 'Titles (comma separated)']],
  replaceUrlPrefix: [['from', 'Old prefix'], ['to', 'New prefix']],
};

function presetFor(kind) {
  const d = demoOperations;
  if (site !== SAMPLE) return { spaceKey: site.spaces[0].key, fromSpace: site.spaces[0].key };
  if (kind === 'renameTitle') return { spaceKey: d.renameTitle.spaceKey, from: d.renameTitle.from, to: d.renameTitle.to };
  if (kind === 'repairTitle') return { spaceKey: d.repairTitle.spaceKey, from: d.repairTitle.from, to: d.repairTitle.to };
  if (kind === 'moveSpace') return { fromSpace: d.moveSpace.fromSpace, toSpace: d.moveSpace.toSpace, titles: d.moveSpace.titles.join(', ') };
  return { from: d.replaceUrlPrefix.from, to: d.replaceUrlPrefix.to };
}

function renderFields() {
  const kind = $('op-kind').value;
  const preset = presetFor(kind);
  $('op-fields').replaceChildren(...FIELDS[kind].map(([key, label]) =>
    el('input', { id: `op-${key}`, 'aria-label': label, placeholder: label, value: preset[key] ?? '' })));
}

function readOperation() {
  const kind = $('op-kind').value;
  const v = (k) => $(`op-${k}`).value.trim();
  if (kind === 'renameTitle' || kind === 'repairTitle') return { op: 'renameTitle', spaceKey: v('spaceKey'), from: v('from'), to: v('to') };
  if (kind === 'moveSpace') return { op: 'moveSpace', fromSpace: v('fromSpace'), toSpace: v('toSpace'), titles: v('titles').split(',').map((t) => t.trim()).filter(Boolean) };
  return { op: 'replaceUrlPrefix', from: v('from'), to: v('to') };
}

function renderPlan(plan) {
  $('plan-out').hidden = false;
  const s = plan.summary;
  $('plan-summary').textContent = `${s.pagesChanged} page(s) would change with ${s.edits} edit(s). ${s.conflicts} conflict(s), ${s.skipped} skipped, ${s.pagesRefused} refused.`;
  $('plan-conflicts').replaceChildren(...plan.conflicts.map((c) => el('li', { text: `${c.code}: ${c.message}` })),
    ...plan.skipped.map((k) => el('li', { text: `skipped (${k.code}) on page ${k.pageId}` })));
  const blocks = plan.pages.filter((p) => p.status === 'patch').map((p) => {
    const pre = el('pre', { class: 'code diff', 'data-testid': 'diff' });
    for (const line of p.diff.split('\n')) {
      if (!line) continue;
      const cls = line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@') ? 'hunk' : line[0] === '+' ? 'add' : line[0] === '-' ? 'del' : 'ctx';
      pre.append(el('div', { class: `ln ${cls}`, text: line }));
    }
    return el('div', {}, el('h3', { text: `${p.spaceKey} / ${p.title}` }), pre);
  });
  $('plan-diffs').replaceChildren(...blocks);
  $('rollback-json').textContent = JSON.stringify(plan.rollback, null, 2);
  $('btn-apply').disabled = !!applied || s.pagesChanged === 0;
  $('btn-rollback').disabled = !applied;
  if (!applied) $('roundtrip-status').textContent = '';
}

function planNow() {
  lastPlan = planRewrite({ pages: currentPages(), spaces: site.spaces, operations: [readOperation()], now: site.now, siteHosts: site.siteHosts });
  renderPlan(lastPlan);
}

function applyNow() {
  if (!lastPlan || applied) return;
  const before = analysis.summary;
  const { bodies: next, refused } = applyPlan(lastPlan, bodies);
  for (const [id, body] of next) bodies.set(id, body);
  applied = { plan: lastPlan, ids: [...next.keys()] };
  recompute();
  $('btn-apply').disabled = true;
  $('btn-rollback').disabled = false;
  const after = analysis.summary;
  $('roundtrip-status').textContent = `Applied to ${next.size} page(s), ${refused.length} refused. Broken links ${before.brokenLinks} -> ${after.brokenLinks}; readiness ${before.readiness.score} -> ${after.readiness.score}.`;
}

function rollbackNow() {
  if (!applied) return;
  const restored = rollbackAll(applied.plan.rollback, bodies);
  for (const [id, body] of restored) bodies.set(id, body);
  let identical = true;
  for (const [id, body] of original) if (bodies.get(id) !== body) identical = false;
  recompute();
  $('btn-rollback').disabled = true;
  lastPlan = null;
  $('btn-apply').disabled = true;
  $('roundtrip-status').textContent = `Rolled back ${restored.size} page(s). Byte-identical to the original: ${identical}.`;
  applied = null;
}

// ------------------------------------------------------------------- export
function exportAs(kind) {
  const view = scoped();
  const out = kind === 'csv' ? { name: 'linkguard-findings.csv', type: 'text/csv', text: findingsToCsv(view.findings) }
    : kind === 'markdown' ? { name: 'linkguard-report.md', type: 'text/markdown', text: toMarkdown(view, { title: site === SAMPLE ? 'LinkGuard audit: sample site' : `LinkGuard audit: ${site.spaces[0].name}` }) }
      : { name: 'linkguard-report.json', type: 'application/json', text: toJson(view) };
  const url = URL.createObjectURL(new Blob([out.text], { type: out.type }));
  const a = el('a', { href: url, download: out.name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  $('export-status').textContent = `${out.name}: ${out.text.length} characters.`;
  $('export-preview').textContent = out.text.slice(0, 3000);
}

// ---------------------------------------------------------------- own space
function showSite(next) {
  site = next;
  original = new Map(site.pages.map((p) => [p.id, p.body]));
  bodies = new Map(original);
  lastPlan = null; applied = null;
  $('plan-out').hidden = true;
  $('export-status').textContent = ''; $('export-preview').textContent = '';
  $('f-type').value = 'all'; $('f-severity').value = 'all'; $('f-query').value = '';
  $('scope').replaceChildren(el('option', { value: 'all', text: 'All spaces' }), ...site.spaces.map((s) => el('option', { value: s.key, text: `${s.name} (${s.key})` })));
  $('own-sample').hidden = site === SAMPLE;
  renderFields();
  recompute();
}

function showStep() {
  const href = own.open[0];
  $('own-steps').hidden = !href;
  if (!href) return;
  $('own-step-text').textContent = own.files === 0 ? 'Open this address, signed in to Confluence if it needs that:' : own.pages.size ? `${own.pages.size} pages read. There are more, open the next address:` : 'Space found. Now open its pages:';
  $('own-link').href = href; $('own-link').textContent = href;
  $('own-file').value = '';
}

function startOwn() {
  const space = spaceFromAddress($('own-address').value);
  if (!space) { $('own-steps').hidden = true; $('own-status').textContent = 'Paste the address of a page in your space. It has /spaces/KEY or /display/KEY in it.'; return; }
  own = emptyImport(space);
  $('own-status').textContent = '';
  showStep();
}

async function readOwn() {
  const file = $('own-file').files[0];
  const started = own;
  if (!file || !started) return;
  try {
    const next = addFile(started, await file.text());
    if (own !== started) return;
    own = next;
    $('own-status').textContent = '';
    showStep();
    if (!own.done) return;
    showSite(toSite(own, new Date().toISOString()));
    const n = analysis.summary.brokenLinks;
    $('own-status').textContent = `${analysis.summary.pages} pages read. ${n} ${n === 1 ? 'link goes' : 'links go'} to a page title that is not in this space${n ? ', listed below' : ''}. A page you are not allowed to see counts as missing. Not checked: links into other spaces, and links by page number to a page outside this space.`;
    $('f-type').value = 'broken-link';
    renderFindings(scoped());
    selectTab('findings');
  } catch (err) { $('own-status').textContent = err.message; $('own-file').value = ''; }
}

// --------------------------------------------------------------------- init
function init() {
  $('f-type').replaceChildren(...FINDING_TYPES.map((t) => el('option', { value: t, text: t === 'all' ? 'All types' : t })));
  $('f-severity').replaceChildren(...['all', 'high', 'medium', 'low'].map((t) => el('option', { value: t, text: t === 'all' ? 'Any severity' : t })));
  $('rovo-starters').replaceChildren(...demoRovoStarters.map((starter, idx) => {
    const btn = el('button', { type: 'button', 'data-testid': `rovo-starter-${idx}`, text: starter });
    btn.addEventListener('click', () => { activeStarter = idx; renderRovoAndTwg(scoped()); });
    return btn;
  }));
  for (const t of TABS) {
    $(`tab-${t}`).addEventListener('click', () => selectTab(t));
  }
  $('own-start').addEventListener('click', startOwn);
  $('own-address').addEventListener('keydown', (e) => { if (e.key === 'Enter') startOwn(); });
  $('own-file').addEventListener('change', readOwn);
  $('own-sample').addEventListener('click', () => { own = null; $('own-steps').hidden = true; $('own-status').textContent = ''; showSite(SAMPLE); selectTab('score'); });
  $('scope').addEventListener('change', renderAll);
  for (const id of ['f-type', 'f-severity']) $(id).addEventListener('change', () => renderFindings(scoped()));
  $('f-query').addEventListener('input', () => renderFindings(scoped()));
  $('op-kind').addEventListener('change', renderFields);
  $('btn-plan').addEventListener('click', planNow);
  $('btn-apply').addEventListener('click', applyNow);
  $('btn-rollback').addEventListener('click', rollbackNow);
  for (const k of ['csv', 'markdown', 'json']) $(`btn-${k}`).addEventListener('click', () => exportAs(k));
  showSite(SAMPLE);
  selectTab('score');
  document.documentElement.setAttribute('data-ready', 'true');
}

init();
