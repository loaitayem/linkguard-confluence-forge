import test from 'node:test';
import assert from 'node:assert/strict';
import { parseStorage, decodeEntities, classifyUrl, escapeAttr, rawIndexForDecodedLength, anchorNamesFor, slugifyHeading } from '../src/engine/xhtml-parser.mjs';

test('parser: ac:link with page, space key, anchor and CDATA link text', () => {
  const x = '<ac:link ac:anchor="Setup"><ri:page ri:content-title="Deploy Guide" ri:space-key="ENG" /><ac:plain-text-link-body><![CDATA[read <this> first]]></ac:plain-text-link-body></ac:link>';
  const { links } = parseStorage(x);
  assert.equal(links.length, 1);
  assert.deepEqual([links[0].kind, links[0].title, links[0].spaceKey, links[0].anchor, links[0].text],
    ['page', 'Deploy Guide', 'ENG', 'Setup', 'read <this> first']);
  assert.equal(x.slice(links[0].start, links[0].end), x);
});

test('parser: same-page anchor link, attachment link and attachment with owning page', () => {
  const { links } = parseStorage('<ac:link ac:anchor="top"/><ac:link><ri:attachment ri:filename="a.pdf"/></ac:link><ac:link><ri:attachment ri:filename="b.zip"><ri:page ri:content-title="Files"/></ri:attachment></ac:link>');
  assert.deepEqual(links.map((l) => l.kind), ['anchor', 'attachment', 'attachment']);
  assert.equal(links[0].anchor, 'top');
  assert.equal(links[1].filename, 'a.pdf');
  assert.equal(links[2].title, 'Files');
});

test('parser: href classification covers internal, anchor, external, mailto and unsafe schemes', () => {
  const x = [
    '<a href="/wiki/spaces/ENG/pages/123/Some+Title#Part">a</a>',
    '<a href="#local">b</a>',
    '<a href="https://example.org/x">c</a>',
    '<a href="mailto:ops@example.org?subject=hi">d</a>',
    '<a href="javascript:alert(1)">e</a>',
    '<a href="/wiki/display/ENG/Old+Page">f</a>',
    '<a href="/wiki/pages/viewpage.action?pageId=77">g</a>',
  ].join('');
  const c = parseStorage(x).links.map((l) => l.class);
  assert.deepEqual(c, ['internal-page', 'anchor', 'external', 'mailto', 'unsafe', 'internal-page', 'internal-page']);
  const first = parseStorage(x).links[0];
  assert.equal(first.pageId, '123'); assert.equal(first.spaceKey, 'ENG'); assert.equal(first.anchor, 'Part');
});

test('parser: obfuscated unsafe schemes are still flagged (case, entities, control characters)', () => {
  for (const url of ['JaVaScRiPt:alert(1)', '  javascript:alert(1)', 'java\tscript:alert(1)', 'Java&#x73;cript:void(0)', 'data:text/html,<b>x</b>', 'vbscript:x']) {
    const l = parseStorage(`<a href="${url}">x</a>`).links[0];
    assert.equal(l.class, 'unsafe', url);
  }
});

test('parser: anchor macros, heading text and id attributes become anchors', () => {
  const p = parseStorage('<h2>Verify Health</h2><ac:structured-macro ac:name="anchor"><ac:parameter ac:name="">pre-flight</ac:parameter></ac:structured-macro><span id="mark">x</span><a name="old">y</a>');
  const names = anchorNamesFor(p, 'Deploy Runbook');
  for (const n of ['pre-flight', 'mark', 'old', 'Verify-Health', 'Deploy-Runbook-Verify-Health']) assert.ok(names.has(n), n);
  assert.equal(slugifyHeading('  A   b  c '), 'A-b-c');
});

test('parser: CDATA and comments hide pseudo-markup from link extraction', () => {
  const x = '<ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA[<ri:page ri:content-title="Ghost"/><a href="/wiki/spaces/X/pages/1">z</a>]]></ac:plain-text-body></ac:structured-macro><!-- <a href="https://hidden.example">no</a> -->';
  assert.equal(parseStorage(x).links.length, 0);
});

test('parser: XML entities decode (named, numeric, hex) and bad ones degrade safely', () => {
  assert.equal(decodeEntities('R&amp;D &lt;b&gt; &quot;q&quot; &apos;s&apos; &#65;&#x42; &nbsp;'), 'R&D <b> "q" \'s\' AB  ');
  assert.equal(decodeEntities('&#0; &#xD800; &#1114112; &bogus; & &#; &amp'), '� � � &bogus; & &#; &amp');
  const l = parseStorage('<ac:link><ri:page ri:content-title="Q&amp;A &quot;Notes&quot;"/></ac:link>').links[0];
  assert.equal(l.title, 'Q&A "Notes"');
  assert.equal(escapeAttr('a&b<c>"d'), 'a&amp;b&lt;c&gt;&quot;d');
  assert.equal(rawIndexForDecodedLength('a&amp;b', 2), 6);
  assert.equal(rawIndexForDecodedLength('a&#x1F600;b', 2), -1);
});

test('parser: multi-line, single-quoted and unquoted attributes keep exact value spans', () => {
  const x = `<ac:link><ri:page
      ri:content-title='Spaced   Title'
      ri:space-key=ENG
   /></ac:link>`;
  const l = parseStorage(x).links[0];
  assert.equal(l.title, 'Spaced   Title');
  assert.equal(l.spaceKey, 'ENG');
  assert.equal(x.slice(l.ref.titleAttr.rawStart, l.ref.titleAttr.rawEnd), 'Spaced   Title');
  assert.equal(l.ref.titleAttr.quote, "'");
  assert.equal(l.ref.spaceAttr.quote, '');
});

test('parser: malformed input never throws and reports diagnostics', () => {
  const cases = ['<a href="x', '<ac:link><ri:page ri:content-title="x"', '< not a tag > 1 < 2', '<![CDATA[never closed', '<!-- never closed', '<<<>>>', '<a b=">', '<ac:link ac:anchor="x">'];
  for (const x of cases) {
    const r = parseStorage(x);
    assert.ok(Array.isArray(r.links), x);
  }
  assert.ok(parseStorage('<ac:link ac:anchor="x"><ri:page ri:content-title="T"/>').diagnostics.some((d) => d.code === 'unclosed-ac-link'));
  assert.equal(parseStorage('<ac:link ac:anchor="x"><ri:page ri:content-title="T"/>').links.length, 1);
  assert.ok(parseStorage('<![CDATA[never').diagnostics.some((d) => d.code === 'unterminated-cdata'));
});

test('parser: adversarial fixtures finish within their elapsed-time limit', () => {
  const unit = ['<a '.repeat(60000), '<ac:link '.repeat(40000), '<<<<&#'.repeat(30000), '<a href="'.repeat(30000), '<![CDATA['.repeat(20000), '<!--'.repeat(20000), '&'.repeat(200000), `<a href="${'x'.repeat(200000)}`];
  unit.push('<ac:link>'.repeat(30_000) + '</ac:image>'.repeat(30_000));
  const started = Date.now();
  for (const x of unit) parseStorage(x);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 2500, `took ${elapsed} ms`);
});

test('parser: classifyUrl respects site hosts and protocol-relative URLs', () => {
  assert.equal(classifyUrl('https://acme.atlassian.net/wiki/spaces/ENG/pages/5/T', { siteHosts: ['acme.atlassian.net'] }).class, 'internal-page');
  assert.equal(classifyUrl('https://other.atlassian.net/wiki/spaces/ENG/pages/5/T', { siteHosts: ['acme.atlassian.net'] }).class, 'external');
  assert.equal(classifyUrl('//cdn.example.org/a.js').class, 'external');
  assert.equal(classifyUrl('').class, 'empty');
  assert.equal(classifyUrl('docs/page.html').class, 'relative');
});
