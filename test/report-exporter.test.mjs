import test from 'node:test';
import assert from 'node:assert/strict';
import { neutralizeCell, toCsv, findingsToCsv, toMarkdown, toJson, stableStringify } from '../src/engine/report-exporter.mjs';
import { analyzeSite } from '../src/engine/graph-analyzer.mjs';
import { spaces, pages, AS_OF, SITE_HOSTS } from '../demo/fixture.mjs';

const site = analyzeSite({ spaces, pages, now: AS_OF, siteHosts: SITE_HOSTS });

test('csv: every formula trigger character is neutralized (= + - @ TAB CR)', () => {
  for (const trigger of ['=', '+', '-', '@', '\t', '\r']) {
    const cell = `${trigger}SUM(1+1)`;
    assert.equal(neutralizeCell(cell), `'${cell}`, JSON.stringify(trigger));
  }
  assert.equal(neutralizeCell('=cmd|\' /C calc\'!A0'), `'=cmd|' /C calc'!A0`);
});

test('csv: triggers hidden behind leading blanks are neutralized too', () => {
  assert.equal(neutralizeCell('  =1+1'), `'  =1+1`);
  assert.equal(neutralizeCell('\n@SUM(A1)'), `'\n@SUM(A1)`);
});

test('csv: ordinary text, numbers and empty values pass through unchanged', () => {
  assert.equal(neutralizeCell('Deploy Runbook'), 'Deploy Runbook');
  assert.equal(neutralizeCell('a-b=c'), 'a-b=c');
  assert.equal(neutralizeCell(-5), '-5');
  assert.equal(neutralizeCell(null), '');
  assert.equal(neutralizeCell(undefined), '');
  assert.equal(neutralizeCell(''), '');
});

test('csv: RFC 4180 quoting, doubled quotes, CRLF endings and a trailing CRLF', () => {
  const csv = toCsv([{ a: 'x,y', b: 'say "hi"', c: 'line1\nline2' }, { a: 'plain', b: '', c: 'z' }], ['a', 'b', 'c']);
  assert.equal(csv, 'a,b,c\r\n"x,y","say ""hi""","line1\nline2"\r\nplain,,z\r\n');
});

test('csv: a hostile page title cannot become a formula in the exported findings', () => {
  const evil = [{ severity: 'high', type: 'broken-link', spaceKey: 'S', pageId: '1', pageTitle: '=HYPERLINK("http://x.example","go")', message: '+cmd', detail: { reason: '@x' } }];
  const csv = findingsToCsv(evil);
  const [header, row] = csv.trim().split('\r\n');
  assert.equal(header, 'severity,type,space,page_id,page_title,message,detail');
  assert.ok(row.includes(`"'=HYPERLINK(""http://x.example"",""go"")"`), row);
  assert.ok(row.includes(",'+cmd,"), row);
  // no unquoted field in the whole document starts with a trigger
  for (const line of csv.trim().split('\r\n').slice(1)) assert.ok(!/(^|,)[=+@\t]/.test(line.replace(/"[^"]*"/g, '""')), line);
});

test('csv: the real fixture report exports one row per finding', () => {
  const csv = findingsToCsv(site.findings);
  assert.equal(csv.trim().split('\r\n').length, site.findings.length + 1);
});

test('markdown: summary carries the score, key numbers and escaped finding text', () => {
  const md = toMarkdown(site, { title: 'Sample | audit' });
  assert.match(md, /^# Sample \\\| audit/);
  assert.match(md, new RegExp(`AI readiness score: ${site.summary.readiness.score} / 100`));
  assert.match(md, /Broken internal links \| 5/);
  const hostile = { ...site, findings: [{ severity: 'low', type: 'x', spaceKey: 'S', pageTitle: '<script>|[x](y)', message: 'm' }] };
  const out = toMarkdown(hostile);
  assert.ok(!out.includes('<script>'));
  assert.ok(out.includes('&lt;script&gt;\\|\\[x\\](y)'));
});

test('json: deterministic, key-sorted and parseable', () => {
  const a = toJson(site);
  const b = toJson(JSON.parse(JSON.stringify(site)));
  assert.equal(a, b);
  assert.deepEqual(JSON.parse(a).summary, site.summary);
  assert.equal(stableStringify({ b: 1, a: [{ d: 1, c: 2 }] }, 0), '{"a":[{"c":2,"d":1}],"b":1}');
  assert.throws(() => { const o = {}; o.self = o; stableStringify(o); }, /circular/);
});

test('csv: line-feed and full-width formula markers receive a literal prefix', () => {
  for (const marker of ['\n', '＝', '＋', '－', '＠']) assert.equal(neutralizeCell(' ' + marker + 'sample'), "' " + marker + 'sample');
});
