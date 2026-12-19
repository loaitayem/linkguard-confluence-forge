import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDemoServer } from '../scripts/serve-demo.mjs';
import { withChrome, chromeAvailable } from './helpers/chrome.mjs';
import { analyzeSite } from '../src/engine/graph-analyzer.mjs';
import { spaces, pages, AS_OF, SITE_HOSTS } from '../demo/fixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const expected = analyzeSite({ spaces, pages, now: AS_OF, siteHosts: SITE_HOSTS }).summary;
const haveChrome = await chromeAvailable();
const opts = { skip: haveChrome ? false : 'Google Chrome is not installed here' };

/** Serve `base` on 127.0.0.1 (ephemeral port) and return its origin. */
async function serve(base) {
  const server = createDemoServer(base);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}
const kpi = (id) => `Number(document.querySelector('[data-testid="kpi-${id}"] .kpi-value').firstChild.textContent)`;

async function openDemo(ctl, url) {
  await ctl.send('Page.navigate', { url });
  await ctl.waitFor(`document.documentElement?.getAttribute('data-ready') === 'true'`, 15000);
}

test('demo html: only relative ./ asset paths, no remote URLs, strict CSP', () => {
  const html = fs.readFileSync(path.join(root, 'demo/index.html'), 'utf8');
  const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]).filter((u) => u !== 'data:,');
  assert.ok(refs.length >= 2);
  for (const u of refs) assert.ok(u.startsWith('./'), `asset path ${u}`);
  assert.ok(!/https?:\/\//.test(html.replace(/<title>[\s\S]*?<\/title>/, '')));
  assert.match(html, /Content-Security-Policy/);
  for (const f of ['app.mjs', 'fixture.mjs']) {
    const src = fs.readFileSync(path.join(root, 'demo', f), 'utf8');
    for (const m of src.matchAll(/from\s+'([^']+)'/g)) assert.ok(m[1].startsWith('./') || m[1].startsWith('../'), `${f} imports ${m[1]}`);
  }
});

test('demo browser: headless Chrome over 127.0.0.1 renders real KPI counts with zero JS errors', opts, async () => {
  const { server, origin } = await serve(root);
  try {
    await withChrome(async (c) => {
      await openDemo(c, `${origin}/demo/index.html`);
      assert.equal(await c.evaluate(kpi('readiness')), expected.readiness.score);
      assert.equal(await c.evaluate(kpi('broken-links')), expected.brokenLinks);
      assert.equal(await c.evaluate(kpi('broken-anchors')), expected.brokenAnchors);
      assert.equal(await c.evaluate(kpi('orphans')), expected.orphanPages);
      assert.equal(await c.evaluate(kpi('stale')), expected.stalePages);
      assert.equal(await c.evaluate(kpi('duplicates')), expected.duplicateTitles);
      assert.ok((await c.evaluate(`document.querySelectorAll('[data-testid="finding-row"]').length`)) > 20);
      assert.match(await c.evaluate(`document.getElementById('asof').textContent`), /30 pages, 3 spaces/);
      assert.deepEqual(c.problems, []);
      assert.ok(c.requests.every((r) => r.url.startsWith(origin) || r.url.startsWith('data:')), 'no request leaves 127.0.0.1');
    });
  } finally { server.close(); }
});

test('demo browser: scope, filters, rewrite dry run, apply and rollback all work end to end', opts, async () => {
  const { server, origin } = await serve(root);
  try {
    await withChrome(async (c) => {
      await openDemo(c, `${origin}/demo/index.html`);
      // scope switch recomputes the cards for one space
      await c.evaluate(`(() => { const s = document.getElementById('scope'); s.value = 'HR'; s.dispatchEvent(new Event('change')); })()`);
      const hr = analyzeSite({ spaces, pages, now: AS_OF, siteHosts: SITE_HOSTS }).summary.spacesDetail.find((x) => x.key === 'HR');
      assert.equal(await c.evaluate(kpi('broken-links')), hr.brokenLinks);
      await c.evaluate(`(() => { const s = document.getElementById('scope'); s.value = 'all'; s.dispatchEvent(new Event('change')); })()`);
      // filter by type
      await c.evaluate(`(() => { const s = document.getElementById('f-type'); s.value = 'broken-link'; s.dispatchEvent(new Event('change')); })()`);
      assert.equal(await c.evaluate(`document.querySelectorAll('[data-testid="finding-row"]').length`), expected.brokenLinks);
      // dry run, apply, verify KPI improvement, roll back, verify byte identity
      await c.evaluate(`(() => { const s = document.getElementById('op-kind'); s.value = 'repairTitle'; s.dispatchEvent(new Event('change')); })()`);
      await c.evaluate(`document.getElementById('btn-plan').click()`);
      await c.waitFor(`!document.getElementById('plan-out').hidden`);
      assert.ok((await c.evaluate(`document.querySelectorAll('[data-testid="diff"]').length`)) >= 1);
      assert.match(await c.evaluate(`document.getElementById('rollback-json').textContent`), /"beforeSha256": "[0-9a-f]{64}"/);
      await c.evaluate(`document.getElementById('btn-apply').click()`);
      assert.equal(await c.evaluate(kpi('broken-links')), expected.brokenLinks - 2);
      await c.evaluate(`document.getElementById('btn-plan').click()`);
      assert.equal(await c.evaluate(`document.getElementById('btn-rollback').disabled`), false);
      assert.equal(await c.evaluate(`document.getElementById('btn-apply').disabled`), true);
      await c.evaluate(`document.getElementById('btn-rollback').click()`);
      assert.match(await c.evaluate(`document.getElementById('roundtrip-status').textContent`), /Byte-identical to the original: true/);
      assert.equal(await c.evaluate(kpi('broken-links')), expected.brokenLinks);
      // exports render a preview
      await c.evaluate(`document.getElementById('btn-csv').click()`);
      assert.match(await c.evaluate(`document.getElementById('export-preview').textContent`), /^severity,type,space,page_id/);
      await c.evaluate(`document.getElementById('btn-markdown').click()`);
      assert.match(await c.evaluate(`document.getElementById('export-preview').textContent`), /^# LinkGuard audit: sample site/);
      await c.evaluate(`document.getElementById('btn-json').click()`);
      assert.match(await c.evaluate(`document.getElementById('export-preview').textContent`), /^\{/);
      assert.deepEqual(c.problems, []);
    });
  } finally { server.close(); }
});

test('demo browser: works under a URL subpath (no root-relative asset paths)', opts, async () => {
  const mount = fs.mkdtempSync(path.join(root, '..', '.lg-sub-'));
  const sub = path.join(mount, 'x', 'y');
  try {
    fs.mkdirSync(path.join(sub, 'src'), { recursive: true });
    fs.cpSync(path.join(root, 'demo'), path.join(sub, 'demo'), { recursive: true });
    fs.cpSync(path.join(root, 'src', 'engine'), path.join(sub, 'src', 'engine'), { recursive: true });
    const { server, origin } = await serve(mount);
    try {
      await withChrome(async (c) => {
        await openDemo(c, `${origin}/x/y/demo/index.html`);
        assert.equal(await c.evaluate(kpi('broken-links')), expected.brokenLinks);
        assert.deepEqual(c.problems, []);
      });
    } finally { server.close(); }
  } finally { fs.rmSync(mount, { recursive: true, force: true }); }
});

test('demo browser: all 5 tabs render cleanly including Teamwork Graph blast radius and Rovo & MCP preview', opts, async () => {
  const { server, origin } = await serve(root);
  try {
    await withChrome(async (c) => {
      await openDemo(c, `${origin}/demo/index.html`);
      const tabs = ['score', 'findings', 'rewrite', 'export', 'rovo'];
      for (const tab of tabs) {
        await c.evaluate(`document.getElementById('tab-${tab}').click()`);
        assert.equal(await c.evaluate(`document.getElementById('tab-${tab}').getAttribute('aria-selected')`), 'true', `tab ${tab} selected`);
        assert.equal(await c.evaluate(`document.getElementById('panel-${tab}').hidden`), false, `panel ${tab} visible`);
        assert.ok((await c.evaluate(`document.getElementById('panel-${tab}').offsetHeight`)) > 0, `panel ${tab} rendered`);
      }
      assert.ok((await c.evaluate(`document.querySelectorAll('[data-testid="twg-row"]').length`)) >= 5);
      assert.match(await c.evaluate(`document.getElementById('twg-table').textContent`), /Maya Lin|Platform Reliability/);
      assert.match(await c.evaluate(`document.getElementById('mcp-endpoint').textContent`), /https:\/\/mcp\.atlassian\.com\/forge\/<appId>/);
      await c.evaluate(`document.querySelector('[data-testid="rovo-starter-1"]').click()`);
      assert.match(await c.evaluate(`document.getElementById('rovo-preview').textContent`), /LinkGuard Steward/);
      assert.deepEqual(c.problems, []);
      assert.ok(c.requests.every((r) => r.url.startsWith(origin) || r.url.startsWith('data:')), 'no request leaves 127.0.0.1');
    });
  } finally { server.close(); }
});
