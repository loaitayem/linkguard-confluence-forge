import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { assembleArtifact, freshnessText } from '../src/frontend/view-model.mjs';
import { rollbackBody } from '../src/engine/rewrite-planner.mjs';
import {
  createResolverFunctions, createHandler, createDefaultConfluenceClient, createDefaultStorageClient, splitForStorage, saveChunked, loadChunked,
  parseRetryAfter, assertSafeApiPath, fetchAll, reportKey, MAX_STORAGE_VALUE_BYTES, RESOLVER_FUNCTION_NAMES,
} from '../src/index.js';
import * as entry from '../src/index.js';
import { createMockConfluence, createMockStorage, FIXED_NOW, noSleep } from './helpers/mock-forge.mjs';
import { pages as FIX_PAGES, demoOperations } from '../demo/fixture.mjs';

const setup = (o = {}, deps = {}) => {
  const confluence = createMockConfluence(o);
  const storage = createMockStorage();
  const sleep = noSleep();
  const fns = createResolverFunctions({ confluenceClient: confluence, storageClient: storage, now: () => FIXED_NOW, sleep, ...deps });
  return { confluence, storage, sleep, fns };
};
const context = { siteUrl: 'https://acme.atlassian.net' };

test('resolver: importing src/index.js needs no node_modules (lazy @forge/api)', async () => {
  assert.equal(typeof entry.handler, 'function');
  assert.equal(typeof entry.runScheduledAudit, 'function');
  assert.deepEqual(RESOLVER_FUNCTION_NAMES, [
    'scanSpace', 'scanSite', 'getPageHealth', 'getPageTeamworkContext',
    'planBulkRewrite', 'exportReport', 'getExportPage', 'getRollbackPage',
  ]);
  const r = await entry.handler({ call: { functionKey: 'scanSite', payload: {} }, context: {} }, {}).catch((e) => e);
  assert.ok(r instanceof Error);
  assert.match(r.message, /@forge\/resolver|Cannot find/);
});

test('resolver: scanSite follows cursor pagination across every page and space', async () => {
  const { confluence, fns } = setup({ pageSize: 4 });
  const res = await fns.scanSite({ payload: {}, context });
  assert.equal(res.ok, true);
  assert.equal(res.report.summary.pages, 30);
  assert.equal(res.report.summary.spaces, 3);
  assert.equal(res.report.partial, false);
  const cursors = confluence.calls.filter((c) => c.includes('cursor='));
  assert.ok(cursors.length >= 5, `expected many cursor requests, saw ${cursors.length}`);
  assert.ok(confluence.calls.every((c) => c.startsWith('/wiki/api/v2/')), 'only Confluence v2 paths are requested');
  // 5 in the offline fixture minus the redirect-cycle link: the REST API exposes no redirect metadata.
  assert.equal(res.report.summary.brokenLinks, 4);
});

test('resolver: 429 with Retry-After is honored, then the scan succeeds', async () => {
  const { sleep, fns } = setup({ inject: (n) => (n === 1 ? { status: 429, retryAfter: '7' } : n === 3 ? { status: 429 } : null) });
  const res = await fns.scanSpace({ payload: { spaceKey: 'ENG' }, context });
  assert.equal(res.ok, true);
  assert.equal(res.report.summary.pages, 16);
  assert.deepEqual(sleep.waits, [7000, 500], 'first wait follows Retry-After, second falls back to exponential backoff');
});

test('resolver: persistent 429 gives up after the retry budget with a typed error', async () => {
  const { sleep, fns } = setup({ inject: () => ({ status: 429, retryAfter: '1' }) }, { maxRetries: 3 });
  const res = await fns.scanSite({ payload: {}, context });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'confluence-429');
  assert.equal(sleep.waits.length, 3);
});

test('resolver: Retry-After parsing accepts seconds and HTTP dates and caps absurd waits', () => {
  assert.equal(parseRetryAfter('3'), 3000);
  assert.equal(parseRetryAfter('1.5'), 1500);
  assert.equal(parseRetryAfter('999999'), 30000);
  assert.equal(parseRetryAfter(new Date(10_000).toUTCString(), 4000), 6000);
  assert.equal(parseRetryAfter('garbage'), null);
  assert.equal(parseRetryAfter(null), null);
});

test('resolver: storage chunking keeps every stored value under 240 KB and round-trips exactly', async () => {
  const storage = createMockStorage();
  const big = { text: 'é€😀 '.repeat(120_000), rows: Array.from({ length: 2000 }, (_, i) => ({ i, s: `row ${i} "quoted" \\ back` })) };
  const meta = await saveChunked(storage, 'report:big', big);
  assert.ok(meta.chunks >= 3, `chunks: ${meta.chunks}`);
  assert.ok(storage.stats.maxBytes <= MAX_STORAGE_VALUE_BYTES, `max value ${storage.stats.maxBytes}`);
  assert.deepEqual(await loadChunked(storage, 'report:big'), big);
  const small = await saveChunked(storage, 'report:big', { tiny: true });
  assert.equal(small.chunks, 1);
  assert.notEqual(meta.generation, small.generation);
  assert.deepEqual([...storage.map.keys()].filter((k) => k.includes(':chunk:')), [`report:big:gen:${small.generation}:chunk:0`]);
  assert.deepEqual(await loadChunked(storage, 'report:big'), { tiny: true });
});

test('resolver: a corrupted or missing chunk is detected, never silently returned', async () => {
  const storage = createMockStorage();
  const value = { a: 'x'.repeat(400_000) };
  const meta = await saveChunked(storage, 'k', value);
  const key = `k:gen:${meta.generation}:chunk:1`;
  await storage.delete('k:1');
  assert.deepEqual(await loadChunked(storage, 'k'), value);
  await storage.set(key, 'tampered');
  assert.equal(await loadChunked(storage, 'k'), null);
  await storage.delete(key);
  assert.equal(await loadChunked(storage, 'k'), null);
  assert.equal(await loadChunked(storage, 'nothing'), null);
  for (const piece of splitForStorage('😀'.repeat(300_000))) assert.ok(!/[\ud800-\udbff]$/.test(piece), 'never splits a surrogate pair');
});

test('resolver: scanSite persists the site report, per-space slices and bounded history', async () => {
  const { storage, fns } = setup();
  await fns.scanSite({ payload: {}, context });
  const second = await fns.scanSite({ payload: {}, context });
  assert.equal(second.history.length, 2);
  for (const key of ['site', 'space:ENG', 'space:HR', 'space:SUP']) assert.ok(await loadChunked(storage, reportKey(key)), key);
  assert.ok(storage.stats.maxBytes <= MAX_STORAGE_VALUE_BYTES);
});

test('resolver: getPageHealth returns that page\'s findings and reuses the stored scan', async () => {
  const { confluence, fns } = setup();
  const first = await fns.getPageHealth({ payload: { pageId: '1002' }, context });
  assert.equal(first.ok, true);
  assert.equal(first.source, 'fresh');
  assert.equal(first.title, 'Deploy Runbook');
  assert.ok(first.findings.some((f) => f.type === 'broken-link'));
  assert.ok(first.findings.some((f) => f.type === 'stale-page'));
  const calls = confluence.calls.length;
  const second = await fns.getPageHealth({ payload: { pageId: '1002' }, context });
  assert.equal(second.source, 'stored');
  assert.equal(confluence.calls.length - calls, 2, 'only the page and space lookups hit the API');
});

test('resolver: planBulkRewrite returns a dry-run plan with a rollback manifest and writes nothing', async () => {
  const { confluence, fns } = setup();
  const res = await fns.planBulkRewrite({ payload: { scope: { spaceKeys: ['ENG'] }, operations: [demoOperations.repairTitle] }, context });
  assert.equal(res.ok, true);
  assert.equal(res.plan.summary.pagesChanged, 2);
  assert.equal(res.plan.rollback.pages.length, 2);
  assert.ok(confluence.calls.every((c) => !/method=(put|post|delete)/i.test(c)));
  assert.equal(typeof confluence.put, 'undefined', 'the client interface is read only');
});

test('resolver: exportReport produces csv, markdown and json with safe filenames', async () => {
  const { fns } = setup();
  const csv = await fns.exportReport({ payload: { format: 'csv', scope: { type: 'space', spaceKey: 'HR' } }, context });
  assert.equal(csv.ok, true);
  assert.equal(csv.mimeType, 'text/csv');
  assert.match(csv.filename, /^linkguard-HR-\d{4}-\d{2}-\d{2}\.csv$/);
  assert.match(csv.content, /^severity,type,space,page_id,page_title,message,detail\r\n/);
  const md = await fns.exportReport({ payload: { format: 'markdown' }, context });
  assert.match(md.content, /^# LinkGuard audit: site/);
  const json = await fns.exportReport({ payload: { format: 'json' }, context });
  assert.equal(JSON.parse(json.content).summary.pages, 30);
  assert.equal(json.bytes, Buffer.byteLength(json.content, 'utf8'));
});

test('resolver: inputs are validated and errors are returned, never thrown', async () => {
  const { fns } = setup();
  assert.equal((await fns.scanSpace({ payload: { spaceKey: '../etc' }, context })).error.code, 'bad-space-key');
  assert.equal((await fns.scanSpace({ payload: { spaceKey: 'NOPE' }, context })).error.code, 'space-not-found');
  assert.equal((await fns.scanSite({ payload: { staleDays: 0 }, context })).error.code, 'bad-stale-days');
  assert.equal((await fns.getPageHealth({ payload: { pageId: '12ab' }, context })).error.code, 'bad-page-id');
  assert.equal((await fns.planBulkRewrite({ payload: { operations: [], scope: { spaceKey: 'ENG' } }, context })).error.code, 'bad-operations');
  assert.equal((await fns.exportReport({ payload: { format: 'xlsx' }, context })).error.code, 'bad-format');
  assert.equal((await fns.scanSpace({ context })).ok, false);
  assert.equal((await fns.scanSpace()).ok, false);
});

test('resolver: only relative Confluence API paths are ever requested', async () => {
  for (const bad of ['https://evil.example/wiki/api/v2/spaces', '/other/api', '/wiki/api/v2/../admin', '//evil.example', '/wiki/api/v2/a b']) {
    assert.throws(() => assertSafeApiPath(bad), /Refusing|Invalid/, bad);
  }
  assert.equal(assertSafeApiPath('/wiki/api/v2/pages/1?body-format=storage'), '/wiki/api/v2/pages/1?body-format=storage');
  const hostile = { async get() { return { status: 200, ok: true, headers: new Headers(), json: async () => ({ results: [], _links: { next: 'https://evil.example/steal' } }) }; } };
  await assert.rejects(fetchAll({ confluence: hostile, nowMs: () => 0, sleep: async () => {}, maxRetries: 1 }, '/wiki/api/v2/spaces'), /Refusing/);
});

test('resolver: the default adapters call api.asApp().requestConfluence and Forge storage via a lazy loader', async () => {
  const seen = [];
  const stash = new Map();
  const forgeApi = {
    default: Object.fromEntries(['asApp', 'asUser'].map((method) => [method, () => ({
      async requestConfluence(route, init) {
        seen.push({ method, route, init });
        return { status: 200, headers: new Headers(), json: async () => ({ results: [] }) };
      },
    })])),
    assumeTrustedRoute: (p) => `trusted:${p}`,
    storage: { get: async (k) => stash.get(k), set: async (k, v) => { stash.set(k, v); }, delete: async (k) => { stash.delete(k); } },
  };
  const loader = async () => forgeApi;
  const client = createDefaultConfluenceClient(loader);
  await client.get('/wiki/api/v2/spaces');
  assert.equal(seen[0].route, 'trusted:/wiki/api/v2/spaces');
  assert.equal(seen[0].init.headers.Accept, 'application/json');
  const store = createDefaultStorageClient(loader);
  await store.set('a', 1); assert.equal(await store.get('a'), 1); await store.delete('a'); assert.equal(await store.get('a'), undefined);
  // and the full resolver runs through the injected forgeApi without any client injection
  const fns = createResolverFunctions({ forgeApi, now: () => FIXED_NOW });
  const res = await fns.scanSite({ payload: {}, context: { ...context, accountId: 'viewer', license: { active: true } } });
  assert.equal(res.ok, true);
  assert.equal(res.report.summary.pages, 0);
  assert.deepEqual(seen.map((entry) => entry.method), ['asApp', 'asUser']);
});

test('resolver: runScheduledAudit scans the whole site and stores the snapshot', async () => {
  const { storage, fns } = setup({ pageSize: 6 });
  const res = await fns.runScheduledAudit({}, context);
  assert.equal(res.ok, true);
  assert.equal(res.summary.pages, FIX_PAGES.length);
  assert.equal(res.summary.partial, false);
  assert.equal((await storage.get('history:site')).length, 1);
  const failing = setup({ inject: () => ({ status: 500 }) }).fns;
  assert.equal((await failing.runScheduledAudit({}, context)).ok, false);
});

test('resolver: a page budget produces a clearly flagged partial report', async () => {
  const { fns } = setup({}, { maxPages: 10 });
  const res = await fns.scanSite({ payload: {}, context });
  assert.equal(res.report.partial, true);
  assert.match(res.report.partialReason, /budget/);
  assert.ok(res.report.summary.pages <= 10);
});

test('resolver: the Forge handler registers every function on a Resolver instance', async () => {
  class FakeResolver {
    constructor() { this.defs = new Map(); }
    define(name, fn) { this.defs.set(name, fn); }
    getDefinitions() { return async (req, ctx) => this.defs.get(req.call.functionKey)({ payload: req.call.payload, context: ctx }); }
  }
  const confluence = createMockConfluence(); const storage = createMockStorage();
  const h = createHandler({ confluenceClient: confluence, storageClient: storage, now: () => FIXED_NOW }, async () => FakeResolver);
  const res = await h({ call: { functionKey: 'scanSpace', payload: { spaceKey: 'SUP' } } }, context);
  assert.equal(res.ok, true);
  assert.equal(res.report.summary.pages, 8);
});

test('resolver: production licensing is checked before every interactive function can read content', async () => {
  const confluenceClient = createMockConfluence();
  const viewerClient = createMockConfluence();
  const strictFns = createResolverFunctions({
    confluenceClient, viewerClient, storageClient: createMockStorage(), env: { LINKGUARD_REQUIRE_LICENSE: 'true' },
  });
  const sharingFns = createResolverFunctions({
    confluenceClient, viewerClient, storageClient: createMockStorage(), env: {},
  });
  const authenticated = { accountId: 'reader', environmentType: 'PRODUCTION' };
  for (const name of RESOLVER_FUNCTION_NAMES) {
    const denied = await sharingFns[name]({ context: { ...authenticated, license: { active: false } }, payload: { license: { active: true } } });
    assert.equal(denied.error.code, 'unlicensed', name);
  }
  assert.equal((await strictFns.scanSite({ context: authenticated })).error.code, 'unlicensed');
  assert.equal((await sharingFns.scanSite({ context: { license: { active: true } } })).error.code, 'access-denied');
  assert.deepEqual(viewerClient.calls, []);
  assert.deepEqual(confluenceClient.calls, []);
  assert.equal((await sharingFns.scanSpace({ context: authenticated, payload: { spaceKey: 'ENG' } })).tier, 'community');
  for (const [license, tier] of [
    [{ active: true }, 'licensed'],
    [{ active: true, type: 'FREE' }, 'free'],
    [{ active: true, isEvaluation: true }, 'trial'],
  ]) {
    assert.equal((await strictFns.scanSpace({ context: { ...authenticated, license }, payload: { spaceKey: 'ENG' } })).tier, tier);
  }
  assert.equal((await strictFns.scanSite({ context: { ...authenticated, environmentType: 'DEVELOPMENT' } })).tier, 'development');
  assert.deepEqual(confluenceClient.calls, []);
});

test('resolver: restricted callers receive only their content, even after an app scan and permission revocation', async () => {
  const storageClient = createMockStorage();
  const all = createMockConfluence();
  const visible = FIX_PAGES.filter((page) => page.spaceKey === 'ENG');
  const restricted = createMockConfluence({ spaces: all.spaces.filter((space) => space.key === 'ENG'), pages: visible });
  let viewer = all;
  const fns = createResolverFunctions({ confluenceClient: all, viewerClient: { get: (...args) => viewer.get(...args) }, storageClient });
  const account = (accountId) => ({ accountId, license: { active: true } });
  await fns.runScheduledAudit();
  const operator = await fns.scanSite({ context: account('operator') });
  assert.equal(operator.report.summary.pages, FIX_PAGES.length);
  assert.equal(operator.history.length, 1);
  viewer = restricted;
  const payload = { format: 'json' };
  const report = await fns.exportReport({ context: account('reader'), payload });
  assert.equal(JSON.parse(report.content).summary.pages, visible.length);
  const revoked = await fns.exportReport({ context: account('operator'), payload });
  assert.equal(JSON.parse(revoked.content).summary.pages, visible.length);
  assert.ok(restricted.calls.some((path) => path.includes('ids=20')), 'prior snapshot space permissions were checked');
  const personalView = await fns.scanSite({ context: account('operator') });
  assert.equal(personalView.history.length, 2);
  assert.ok(personalView.history.every((entry) => entry.pages === visible.length), 'history from wider access is excluded');
  const privatePage = FIX_PAGES.find((page) => page.spaceKey === 'HR');
  assert.equal((await fns.getPageHealth({ context: account('reader'), payload: { pageId: privatePage.id } })).error.code, 'access-denied');
  assert.equal((await fns.scanSpace({ context: account('reader'), payload: { spaceKey: 'HR' } })).error.code, 'space-not-found');
  const plan = await fns.planBulkRewrite({ context: account('reader'), payload: {
    scope: { spaceKeys: ['ENG', 'HR'] },
    operations: [{ op: 'moveSpace', fromSpace: 'ENG', toSpace: 'HR' }],
  } });
  assert.equal(plan.error.code, 'space-not-found');
});

test('resolver: a partial run keeps the last complete export and tracks eligible spaces', async () => {
  const storage = createMockStorage();
  const confluenceClient = createMockConfluence();
  const deps = { confluenceClient, storageClient: storage, now: () => FIXED_NOW };
  const first = await createResolverFunctions(deps).scanSite({ payload: {}, context });
  const partialFns = createResolverFunctions({ ...deps, maxSpaces: 1 });
  const partial = await partialFns.scanSite({ payload: {}, context });
  assert.equal(partial.report.partial, true);
  assert.equal(partial.report.coverage.spaces.length, 1);
  assert.equal(partial.report.coverage.spaces[0].complete, true);
  assert.ok(partial.report.summary.pages > 0 && partial.report.summary.pages < first.report.summary.pages);
  const exported = await partialFns.exportReport({ payload: { format: 'json' }, context });
  assert.equal(JSON.parse(exported.content).summary.pages, first.report.summary.pages);
});

test('resolver: a hung downstream request is aborted at the deadline and keeps prior collection results', async () => {
  const nowMs = Date.now;
  let aborted = false;
  const confluence = {
    async get(path, { signal }) {
      if (path.includes('cursor=')) {
        return new Promise((_, reject) => signal.addEventListener('abort', () => {
          aborted = true;
          reject(signal.reason);
        }, { once: true }));
      }
      return { status: 200, json: async () => ({ results: [{ id: '1' }], _links: { next: '?cursor=more' } }) };
    },
  };
  const out = await fetchAll({ confluence, nowMs, maxRetries: 0 }, '/wiki/api/v2/pages', { deadlineMs: nowMs() + 100 });
  assert.deepEqual(out.items, [{ id: '1' }]);
  assert.equal(out.partialReason, 'time budget');
  assert.equal(aborted, true);
});

test('resolver: loads a legacy snapshot and preserves it across an interrupted migration', async () => {
  const storage = createMockStorage();
  const json = JSON.stringify({ summary: 'legacy' });
  const hash = createHash('sha256').update(json).digest('hex');
  await storage.set('old:meta', { chunks: 2, bytes: Buffer.byteLength(json), sha256: hash });
  await storage.set('old:0', json.slice(0, 8));
  await storage.set('old:1', json.slice(8));
  const set = storage.set;
  storage.set = async (key, value) => {
    if (key === 'old:meta') throw new Error('commit failed');
    await set(key, value);
  };
  await assert.rejects(saveChunked(storage, 'old', { summary: 'new' }), /commit failed/);
  assert.deepEqual(await loadChunked(storage, 'old'), JSON.parse(json));
  storage.set = set;
  await saveChunked(storage, 'old', { summary: 'new' });
  assert.equal(await storage.get('old:1'), undefined);
  assert.deepEqual(await loadChunked(storage, 'old'), { summary: 'new' });
});

test('resolver: large export pages reassemble complete UTF-8 and refuse stale or altered file handles', async () => {
  const storage = createMockStorage();
  const fragment = '文📘 "\r\n'.repeat(250);
  const findings = Array.from({ length: 3800 }, (_, n) => ({ id: n, message: fragment }));
  await saveChunked(storage, reportKey('site'), { generatedAt: FIXED_NOW.toISOString(), findings });
  const fns = createResolverFunctions({ confluenceClient: createMockConfluence(), storageClient: storage });
  const file = await fns.exportReport({ payload: { format: 'json' } });
  assert.ok(file.bytes > 5_000_000 && file.pageCount > 1);
  const page = async (index) => {
    const res = await fns.getExportPage({ payload: { artifactId: file.artifactId, index } });
    assert.equal(res.index, index);
    assert.ok(Buffer.byteLength(JSON.stringify(res)) < 240_000);
    return res.content;
  };
  assert.deepEqual(JSON.parse(await assembleArtifact(file, page)).findings, findings);
  await assert.rejects(assembleArtifact({ ...file, sha256: 'different' }, page), /could not be verified/);
  assert.equal((await fns.getExportPage({ payload: { artifactId: file.artifactId, index: -1 } })).error.code, 'bad-artifact-page');
  await fns.exportReport({ payload: { format: 'json' } });
  assert.equal((await fns.getExportPage({ payload: { artifactId: file.artifactId, index: 0 } })).error.code, 'artifact-unavailable');
});

test('resolver: large rollback pages preserve bytes and require current page permission on every fetch', async () => {
  const title = '文📘'.repeat(150);
  const before = `<p>${Array.from({ length: 1100 }, () => `<ac:link><ri:page ri:content-title="${title}"/></ac:link>`).join('')}</p>\r\n`;
  const pages = [
    { id: '1001', spaceKey: 'ENG', title: 'Index', body: before },
    { id: '1002', spaceKey: 'ENG', title: 'Replacement', body: '' },
  ];
  const viewerClient = createMockConfluence({ pages });
  let revoked = false;
  const fns = createResolverFunctions({
    storageClient: createMockStorage(), now: () => FIXED_NOW,
    viewerClient: { get: (path, options) => revoked ? createMockConfluence({ pages: pages.slice(1) }).get(path, options) : viewerClient.get(path, options) },
  });
  const viewerContext = { accountId: 'reader', license: { active: true } };
  const out = await fns.planBulkRewrite({ context: viewerContext, payload: {
    scope: { spaceKey: 'ENG' }, operations: [{ op: 'renameTitle', spaceKey: 'ENG', from: title, to: 'Replacement' }],
  } });
  assert.equal(out.ok, true, out.error?.message);
  const file = out.rollback;
  assert.ok(file.pageCount > 1);
  const getPage = (index, account = viewerContext) => fns.getRollbackPage({
    context: account, payload: { artifactId: file.artifactId, index },
  });
  const rollback = JSON.parse(await assembleArtifact(file, async (index) => (await getPage(index)).content));
  assert.equal(rollbackBody(before.replaceAll(title, 'Replacement'), rollback.pages[0]), before);
  const other = await getPage(0, { ...viewerContext, accountId: 'another-viewer' });
  assert.equal(other.error.code, 'artifact-unavailable');
  revoked = true;
  assert.equal((await getPage(0)).error.code, 'access-denied');
});

test('view model: stale, future and unavailable dates render distinct states', () => {
  assert.equal(freshnessText({ staleDays: null }), 'Date unavailable');
  assert.match(freshnessText({ dateStatus: 'future' }), /in the future/);
  assert.match(freshnessText({ stale: true, staleDays: 181 }), /181 days/);
});

test('resolver: personal spaces do not consume the eligible-space cap', async () => {
  const mock = createMockConfluence({
    pageSize: 2,
    spaces: [{ key: '~personal', type: 'personal' }, { key: 'ENG' }, { key: 'HR' }],
  });
  const fns = createResolverFunctions({ confluenceClient: mock, storageClient: createMockStorage(), maxSpaces: 1 });
  const res = await fns.scanSite({ context });
  assert.equal(res.report.partial, true);
  assert.deepEqual(res.report.coverage.spaces.map((space) => space.key), ['ENG']);
  assert.equal(res.report.summary.pages, FIX_PAGES.filter((page) => page.spaceKey === 'ENG').length);
});

// Atlassian publishes the class as CommonJS, so import() hands it over as default.default.
test('the deployed entry starts with the resolver as Atlassian ships it', async () => {
  const { cpSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join, resolve } = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const dir = mkdtempSync(join(tmpdir(), 'linkguard-'));
  try {
    cpSync(resolve(import.meta.dirname, '../src'), join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
    const pack = join(dir, 'node_modules/@forge/resolver');
    mkdirSync(pack, { recursive: true });
    writeFileSync(join(pack, 'package.json'), '{"name":"@forge/resolver","main":"index.js"}');
    writeFileSync(join(pack, 'index.js'), `Object.defineProperty(exports, "__esModule", { value: true });
exports.default = class { f = {}; define(k, cb) { this.f[k] = cb; }
  getDefinitions() { return ({ call }, context) => typeof this.f[call.functionKey] + ':' + Object.keys(this.f).length; } };`);
    const { handler, RESOLVER_FUNCTION_NAMES } = await import(pathToFileURL(join(dir, 'src/index.js')));
    assert.equal(await handler({ call: { functionKey: 'scanSpace' } }, {}), 'function:' + RESOLVER_FUNCTION_NAMES.length);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
