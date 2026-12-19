import test from 'node:test';
import assert from 'node:assert/strict';
import { spaceFromAddress, firstAddress, emptyImport, addFile, toSite } from '../demo/space-import.mjs';
import { analyzeSite } from '../src/engine/graph-analyzer.mjs';

const link = (t) => `<p><ac:link><ri:page ri:content-title="${t}" /></ac:link></p>`;
const serverPage = (id, title, body, key = 'DOC') => ({ id, title, body: { storage: { value: body } }, version: { when: '2026-12-01T00:00:00Z' }, ancestors: id === '1' ? [] : [{ id: '1' }], space: { key, name: 'Docs', homepage: { id: '1' } } });
const cloudPage = (id, title, body, spaceId = '77') => ({ id, title, spaceId, parentId: id === '1' ? null : '1', version: { createdAt: '2026-12-01T00:00:00Z' }, body: { storage: { value: body } } });
const J = JSON.stringify;

test('addresses: cloud, server, old display form, without https', () => {
  assert.deepEqual(spaceFromAddress('acme.atlassian.net/wiki/spaces/ENG/pages/12/Title'), { kind: 'cloud', origin: 'https://acme.atlassian.net', base: 'https://acme.atlassian.net/wiki', host: 'acme.atlassian.net', key: 'ENG' });
  assert.equal(spaceFromAddress('https://cwiki.apache.org/confluence/display/ZOOKEEPER/Index').base, 'https://cwiki.apache.org/confluence');
  assert.equal(spaceFromAddress('https://wiki.example.org/spaces/~joe/overview').key, '~joe');
  for (const bad of ['', 'acme', 'javascript:alert(1)//spaces/ENG', 'https://u:p@a.example/spaces/ENG', 'https://a.example/spaces/%E0', 'https://a.example/spaces/a<b']) assert.equal(spaceFromAddress(bad), null, bad);
  assert.match(firstAddress(spaceFromAddress('acme.atlassian.net/wiki/spaces/ENG')), /^https:\/\/acme\.atlassian\.net\/wiki\/api\/v2\/spaces\?keys=ENG&limit=1$/);
});

test('server: two files, with a gap left by a hidden page, then dead links are judged', () => {
  let s = emptyImport(spaceFromAddress('https://w.example/confluence/display/DOC/Home'));
  s = addFile(s, J({ start: 0, results: [serverPage('1', 'Home', link('Second') + link('Gone'))], _links: { next: '/rest/api/content?spaceKey=DOC&start=100' } }));
  assert.equal(s.done, false);
  assert.equal(s.open[0], 'https://w.example/confluence/rest/api/content?spaceKey=DOC&start=100');
  assert.throws(() => addFile(s, J({ start: 0, results: [] })), /not the next part/);
  assert.equal(analyzeSite(toSite(s, '2026-12-18T00:00:00Z')).summary.brokenLinks, 0, 'nothing is called dead before the whole space is read');
  s = addFile(s, J({ start: 100, results: [serverPage('2', 'Second', link('Home'))], _links: {} }));
  assert.equal(s.done, true);
  const a = analyzeSite(toSite(s, '2026-12-18T00:00:00Z'));
  assert.equal(a.summary.brokenLinks, 1);
  assert.match(a.findings.find((f) => f.type === 'broken-link').message, /Gone/);
});

const cloudSpace = (...pages) => {
  const c = addFile(emptyImport(spaceFromAddress('acme.atlassian.net/wiki/spaces/ENG')), J({ results: [{ id: '77', key: 'ENG' }] }));
  return analyzeSite(toSite(addFile(c, J({ results: pages, _links: {} })), '2026-12-18T00:00:00Z'));
};

test('jumps to a heading: every spelling Confluence follows counts, others are dead', () => {
  const jump = (name) => `<p><ac:link ac:anchor="${name}" /><a href="#">top</a></p>`;
  const heads = '<h2><span>Slot Provider Interface</span></h2><h2>Quotes</h2><h2>Quotes</h2>';
  for (const name of ['Slot-Provider-Interface', 'SlotProviderInterface', 'Slot Provider Interface', 'My Home-SlotProviderInterface', 'MyHome-SlotProviderInterface', 'Quotes.1', 'comment-1234']) assert.equal(cloudSpace(cloudPage('1', 'My Home', heads + jump(name))).summary.brokenAnchors, 0, name);
  for (const name of ['slot-provider-interface', 'OldTitle-SlotProviderInterface']) assert.equal(cloudSpace(cloudPage('1', 'My Home', heads + jump(name))).summary.brokenAnchors, 0, `Cloud follows ${name}`);
  for (const name of ['Slot', 'Quotes.2', 'NotThere']) assert.equal(cloudSpace(cloudPage('1', 'My Home', heads + jump(name))).summary.brokenAnchors, 1, name);
});

test('on Server, upper and lower case count in a jump', () => {
  const srv = addFile(emptyImport(spaceFromAddress('https://w.example/display/DOC/Home')), J({ start: 0, results: [serverPage('1', 'Home', '<h2>SVN Setup</h2><ac:link ac:anchor="SVN Setup" /><ac:link ac:anchor="svn-setup" />')], _links: {} }));
  assert.equal(analyzeSite(toSite(srv, '2026-12-18T00:00:00Z')).summary.brokenAnchors, 1);
});

test('an archived page can be linked to, but is not audited; macro settings are not titles', () => {
  const a = cloudSpace({ ...cloudPage('1', 'Home', link('Old plan') + link('@self') + link('Gone')), status: 'current' }, { ...cloudPage('2', 'Old plan', link('Nowhere')), status: 'archived' });
  assert.deepEqual([a.summary.pages, a.summary.brokenLinks], [1, 1]);
  assert.match(a.findings.find((f) => f.type === 'broken-link').message, /Gone/);
  assert.ok(a.findings.every((f) => f.pageId === '1'));
});

test('cloud: space first, then pages by cursor', () => {
  let s = emptyImport(spaceFromAddress('acme.atlassian.net/wiki/spaces/ENG'));
  s = addFile(s, J({ results: [{ id: '77', key: 'ENG', name: 'Engineering', homepageId: '1' }], _links: {} }));
  assert.equal(s.open[0], 'https://acme.atlassian.net/wiki/api/v2/spaces/77/pages?limit=250&body-format=storage&status=current&status=archived');
  s = addFile(s, J({ results: [cloudPage('1', 'Home', link('Second'))], _links: { next: '/wiki/api/v2/spaces/77/pages?cursor=abc' } }));
  assert.equal(s.open[0], 'https://acme.atlassian.net/wiki/api/v2/spaces/77/pages?cursor=abc');
  s = addFile(s, J({ results: [cloudPage('2', 'Second', link('Gone'))], _links: {} }));
  const a = analyzeSite(toSite(s, '2026-12-18T00:00:00Z'));
  assert.deepEqual([a.summary.pages, a.summary.brokenLinks, a.summary.orphanPages], [2, 1, 0]);
});

test('wrong files are refused in plain words and change nothing', () => {
  const s = emptyImport(spaceFromAddress('https://w.example/display/DOC/Home'));
  const page = serverPage('1', 'Home', '');
  assert.throws(() => addFile(s, '<!doctype html><title>Log in</title>'), /not JSON/);
  assert.throws(() => addFile(s, J({ statusCode: 404, message: 'No space' })), /Confluence said: No space/);
  assert.throws(() => addFile(s, J({ start: 0, results: [serverPage('1', 'Home', '', 'OTHER')] })), /not from the space DOC/);
  assert.throws(() => addFile(s, J({ start: 0, results: [{ ...page, body: {} }] })), /no text/);
  for (const next of ['https://evil.example/rest/api/content?start=1', '/other?x', '//evil.example/rest/api/content?'] ) assert.throws(() => addFile(s, J({ start: 0, results: [page], _links: { next } })), /another site/, next);
  assert.equal(s.pages.size, 0);
});
