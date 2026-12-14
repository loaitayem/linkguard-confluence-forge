import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeSite, filterFindings, sliceAnalysis, computeReadiness, READINESS_MODEL, normalizeTitle } from '../src/engine/graph-analyzer.mjs';
import { spaces, pages, AS_OF, SITE_HOSTS } from '../demo/fixture.mjs';

const link = (t, o = {}) => `<ac:link${o.anchor ? ` ac:anchor="${o.anchor}"` : ''}><ri:page ri:content-title="${t}"${o.space ? ` ri:space-key="${o.space}"` : ''}/></ac:link>`;
const mk = (id, title, body, extra = {}) => ({ id, title, spaceKey: 'S', body, lastModified: '2026-12-01T00:00:00Z', ...extra });
const NOW = '2026-12-14T00:00:00Z';
const run = (ps, extra = {}) => analyzeSite({ spaces: [{ key: 'S', homepageId: '1' }], pages: ps, now: NOW, ...extra });

const site = analyzeSite({ spaces, pages, now: AS_OF, siteHosts: SITE_HOSTS });

test('graph: fixture site produces the expected headline numbers', () => {
  const s = site.summary;
  assert.equal(s.pages, 30); assert.equal(s.spaces, 3);
  assert.deepEqual(
    [s.brokenLinks, s.brokenAnchors, s.orphanPages, s.stalePages, s.duplicateTitles, s.unsafeLinks, s.redirectCycles],
    [5, 3, 8, 10, 3, 3, 1],
  );
  assert.equal(s.readiness.score, 26);
});

test('graph: broken internal links name the exact reason and target', () => {
  const broken = site.findings.filter((f) => f.type === 'broken-link').map((f) => `${f.pageTitle}|${f.detail.reason}|${f.detail.target}`).sort();
  assert.deepEqual(broken, [
    'Architecture Overview|page-not-found|page 9999',
    'Architecture Overview|redirect-cycle|ENG:Old Billing Service',
    'Deploy Runbook|page-not-found|ENG:Staging Setup',
    'Engineering Home|page-not-found|ENG:Staging Setup',
    'People Home|space-not-found|LEGAL:Legal Hold Process',
  ].sort());
});

test('graph: broken anchors cover local anchors and anchors on other pages', () => {
  const found = site.findings.filter((f) => f.type === 'broken-anchor').map((f) => `${f.pageTitle}|#${f.detail.anchor}`).sort();
  assert.deepEqual(found, ['Deploy Runbook|#Smoke-Tests', 'Macros Library|#Priority-Matrix', 'Rollback Procedure|#Escalation-Matrix']);
  // valid anchors (heading slug, title-prefixed slug, anchor macro, id) are not flagged
  const ok = run([
    mk('1', 'Home', link('A', { anchor: 'Part-One' }) + link('A', { anchor: 'A-Part-One' }) + link('A', { anchor: 'macro-x' })),
    mk('2', 'A', '<h2>Part One</h2><ac:structured-macro ac:name="anchor"><ac:parameter ac:name="">macro-x</ac:parameter></ac:structured-macro>'),
  ]);
  assert.equal(ok.summary.brokenAnchors, 0);
});

test('graph: orphans exclude the space homepage; dead ends are pages with no outbound page links', () => {
  const r = run([mk('1', 'Home', link('B')), mk('2', 'B', ''), mk('3', 'Lonely', link('B'))]);
  assert.deepEqual(r.findings.filter((f) => f.type === 'orphan-page').map((f) => f.pageTitle), ['Lonely']);
  assert.deepEqual(r.findings.filter((f) => f.type === 'dead-end-page').map((f) => f.pageTitle), ['B']);
  assert.equal(r.perPage['2'].inbound, 2);
});

test('graph: self links never count as inbound links', () => {
  const r = run([mk('1', 'Home', ''), mk('2', 'Selfie', link('Selfie'))]);
  assert.equal(r.perPage['2'].inbound, 0);
  assert.equal(r.summary.orphanPages, 1);
});

test('graph: duplicate titles split into same-space case collisions and cross-space repeats', () => {
  const dup = site.findings.filter((f) => f.type === 'duplicate-title');
  const sameSpace = dup.filter((f) => f.detail.scope === 'same-space');
  assert.equal(sameSpace.length, 1);
  assert.equal(sameSpace[0].detail.caseCollision, true);
  assert.deepEqual(dup.filter((f) => f.detail.scope === 'cross-space').map((f) => f.detail.normalized).sort(), ['onboarding guide', 'release notes']);
  assert.equal(normalizeTitle('  Mixed   CASE Title '), 'mixed case title'.replace(' ', ' '));
});

test('graph: redirect cycles are detected once and links into them count as broken', () => {
  const cycle = site.findings.filter((f) => f.type === 'redirect-cycle');
  assert.equal(cycle.length, 1);
  assert.deepEqual(cycle[0].detail.titles.sort(), ['Billing Service (v2)', 'Old Billing Service']);
  const chain = run([
    mk('1', 'Home', link('Stub')),
    mk('2', 'Stub', '', { redirectTo: { title: 'Real' } }),
    mk('3', 'Real', ''),
  ]);
  assert.equal(chain.summary.brokenLinks, 0);
  assert.equal(chain.perPage['3'].inbound, 1);
});

test('graph: staleness boundary is strict (exactly 180 days is fresh, 181 is stale)', () => {
  const day = 86400000;
  const now = Date.parse(NOW);
  const r = run([
    mk('1', 'Home', link('Edge') + link('Over')),
    mk('2', 'Edge', link('Home'), { lastModified: new Date(now - 180 * day).toISOString() }),
    mk('3', 'Over', link('Home'), { lastModified: new Date(now - 181 * day).toISOString() }),
    mk('4', 'Nodate', link('Home'), { lastModified: '' }),
  ]);
  assert.deepEqual(r.findings.filter((f) => f.type === 'stale-page').map((f) => f.pageTitle), ['Over']);
  assert.equal(r.summary.unknownDates, 1);
  const custom = run([mk('1', 'Home', ''), mk('2', 'Old', '', { lastModified: new Date(now - 40 * day).toISOString() })], { staleDays: 30 });
  assert.equal(custom.summary.stalePages, 1);
});

test('graph: stale pages carrying runbook-type labels are escalated one severity step', () => {
  const sev = (title) => site.findings.find((f) => f.type === 'stale-page' && f.pageTitle === title).severity;
  assert.equal(sev('Deploy Runbook'), 'high');
  assert.equal(sev('Dev Environment Setup'), 'medium');
});

test('graph: cross-space links resolve on a complete site and stay unverified on a partial scan', () => {
  const eng = pages.filter((p) => p.spaceKey === 'ENG');
  const partial = analyzeSite({ spaces: [spaces[0]], pages: eng, now: AS_OF, completeSite: false });
  assert.ok(partial.summary.links.unverified >= 2);
  assert.ok(!partial.findings.some((f) => f.type === 'broken-link' && f.detail.target.includes('HR:')));
});

test('graph: readiness score is transparent, bounded and monotonic', () => {
  assert.equal(READINESS_MODEL.reduce((a, m) => a + m.weight, 0), 100);
  const clean = run([mk('1', 'Home', link('B')), mk('2', 'B', link('Home'))]);
  assert.equal(clean.summary.readiness.score, 100);
  const sum = site.summary.readiness.components.reduce((a, c) => a + c.points, 0);
  assert.ok(Math.abs(sum - site.summary.readiness.score) <= 0.5);
  const base = { pages: 100, internalLinks: 100, anchorLinks: 10, totalLinks: 100 };
  let prev = 101;
  for (const broken of [0, 5, 10, 20, 40]) {
    const score = computeReadiness({ ...base, brokenLinks: broken }).score;
    assert.ok(score <= prev && score >= 0); prev = score;
  }
  assert.equal(computeReadiness({ ...base, brokenLinks: 100, stalePages: 100, orphanPages: 100, brokenAnchors: 10, pagesInDuplicateGroups: 100, deadEnds: 100, unsafeLinks: 100 }).score, 0);
  assert.equal(computeReadiness({ pages: 0 }).score, 0);
});

test('graph: output is deterministic regardless of input order', () => {
  const shuffled = [...pages].reverse();
  const a = analyzeSite({ spaces, pages, now: AS_OF, siteHosts: SITE_HOSTS });
  const b = analyzeSite({ spaces: [...spaces].reverse(), pages: shuffled, now: AS_OF, siteHosts: SITE_HOSTS });
  assert.equal(JSON.stringify(a), JSON.stringify(b));
});

test('graph: filterFindings and per-space slices stay consistent with the site report', () => {
  const high = filterFindings(site.findings, { severity: 'high' });
  assert.ok(high.length > 0 && high.every((f) => f.severity === 'high'));
  assert.ok(filterFindings(site.findings, { query: 'staging' }).every((f) => /staging/i.test(`${f.pageTitle} ${f.message}`)));
  assert.equal(filterFindings(site.findings, { type: 'all', severity: '', spaceKey: 'all' }).length, site.findings.length);
  const hr = sliceAnalysis(site, 'HR');
  assert.equal(hr.summary.pages, 6);
  assert.equal(hr.summary.readiness.score, site.summary.spacesDetail.find((r) => r.key === 'HR').readinessScore);
  assert.ok(hr.findings.every((f) => f.spaceKey === 'HR' || f.type === 'duplicate-title'));
});

test('graph: redirect depth exhaustion is reported separately from a repeated page', () => {
  const spaces = [{ key: 'DOC' }];
  const terminal = Array.from({ length: 12 }, (_, index) => ({
    id: String(index + 1), spaceKey: 'DOC', title: `Stage ${index}`, body: '',
    ...(index < 11 ? { redirectTo: { id: String(index + 2) } } : {}),
  }));
  const link = { id: '99', title: 'Index', spaceKey: 'DOC', body: '<ac:link><ri:page ri:content-title="Stage 0"/></ac:link>' };
  const report = analyzeSite({ now: '2026-12-14', spaces, pages: [...terminal, link] });
  assert.equal(report.summary.redirectCycles, 0);
  assert.equal(report.summary.brokenLinks, 0);
  assert.equal(report.findings.find((finding) => finding.type === 'unverified-link').detail.reason, 'redirect_depth_exceeded');
});
