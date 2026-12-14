import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  createRovoActionHandlers, createResolverFunctions, createDefaultTwgClient,
  requireLicense, capRovoResponse, ROVO_MAX_RESPONSE_BYTES, InputError,
} from '../src/index.js';
import * as entry from '../src/index.js';
import {
  licenseLabel, mcpEndpointFor, rovoPromptForPage, summarizeTwgContext, rankTopRiskPages,
} from '../src/frontend/view-model.mjs';
import { analyzeSite } from '../src/engine/graph-analyzer.mjs';
import { createMockConfluence, createMockStorage, FIXED_NOW, noSleep } from './helpers/mock-forge.mjs';
import { spaces as FIX_SPACES, pages as FIX_PAGES, AS_OF, SITE_HOSTS, DEMO_CLOUD_ID, teamworkGraphByPageId } from '../demo/fixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function createMockTwg(overrides = {}) {
  const calls = [];
  return {
    calls,
    async requestTeamworkGraph(query, variables) {
      calls.push({ query, variables });
      if (overrides.handler) return overrides.handler(query, variables);
      const ari = variables.pageAri || '';
      const pageId = ari.split('/').pop();
      const fixture = teamworkGraphByPageId[pageId];
      if (!fixture || fixture.twgStatus !== 'ok') return { data: {} };
      if (query.includes('confluencePageOwners')) {
        return {
          data: {
            confluencePageOwners: {
              edges: fixture.owners.map((u) => ({ node: { __typename: 'AtlassianAccountUser', id: u.accountId, name: u.displayName } })),
            },
          },
        };
      }
      if (query.includes('confluencePageContributors')) {
        return {
          data: {
            confluencePageContributors: {
              edges: fixture.contributors.map((u) => ({ node: { __typename: 'AtlassianAccountUser', id: u.accountId, name: u.displayName } })),
            },
          },
        };
      }
      if (query.includes('confluencePageCreator')) {
        return {
          data: {
            confluencePageCreator: {
              edges: fixture.creator ? [{ node: { __typename: 'AtlassianAccountUser', id: fixture.creator.accountId, name: fixture.creator.displayName } }] : [],
            },
          },
        };
      }
      if (query.includes('confluencePageLinkedConfluencePages')) {
        return {
          data: {
            confluencePageLinkedConfluencePages: {
              edges: fixture.linkedPages.map((p) => ({
                node: { __typename: 'ConfluencePage', id: `ari:cloud:confluence:${DEMO_CLOUD_ID}:page/${p.id}`, title: p.title },
              })),
            },
          },
        };
      }
      if (query.includes('atlassianTeamsBySpace')) {
        return {
          data: {
            atlassianTeamsBySpace: {
              edges: fixture.teams.map((t) => ({ node: { __typename: 'TeamV2', id: t.id, displayName: t.displayName } })),
            },
          },
        };
      }
      return { data: {} };
    },
  };
}

function setupRovo(opts = {}) {
  const viewerClient = createMockConfluence(opts.confluence || {});
  const confluenceClient = createMockConfluence(opts.confluence || {});
  const storageClient = createMockStorage();
  const twgClient = opts.twgClient === undefined ? createMockTwg() : opts.twgClient;
  const handlers = createRovoActionHandlers({
    confluenceClient, viewerClient, storageClient, twgClient,
    env: opts.env ?? {}, now: () => FIXED_NOW, sleep: noSleep(),
  });
  const resolvers = createResolverFunctions({
    confluenceClient, viewerClient, storageClient, twgClient,
    env: opts.env ?? {}, now: () => FIXED_NOW, sleep: noSleep(),
  });
  const context = {
    accountId: 'user-abc-123',
    cloudId: DEMO_CLOUD_ID,
    environmentType: 'PRODUCTION',
    siteUrl: 'https://acme.atlassian.net',
    ...(opts.context || {}),
  };
  return { viewerClient, confluenceClient, storageClient, twgClient, handlers, resolvers, context };
}

// ---------------------------------------------------------------------------
// 1. Exports & dual-mode requireLicense
// ---------------------------------------------------------------------------

test('rovo: top-level action handlers are exported lazily without node_modules', () => {
  assert.equal(typeof entry.rovoAuditSpace, 'function');
  assert.equal(typeof entry.rovoInspectPage, 'function');
  assert.equal(typeof entry.rovoPlanLinkFix, 'function');
  assert.equal(typeof entry.rovoFindStaleOwners, 'function');
});

test('rovo: dual-mode requireLicense enforces explicit license, strict env mode, and community Sharing mode', () => {
  assert.equal(requireLicense({ environmentType: 'PRODUCTION', license: { active: true } }, {}), 'licensed');
  assert.equal(requireLicense({ environmentType: 'PRODUCTION', license: { active: true, type: 'FREE' } }, {}), 'free');
  assert.equal(requireLicense({ environmentType: 'PRODUCTION', license: { active: true, isEvaluation: true } }, {}), 'trial');
  assert.throws(() => requireLicense({ environmentType: 'PRODUCTION', license: { active: false } }, {}), (e) => e instanceof InputError && e.code === 'unlicensed');
  assert.equal(requireLicense({ environmentType: 'PRODUCTION' }, {}), 'community');
  assert.throws(() => requireLicense({ environmentType: 'PRODUCTION' }, { LINKGUARD_REQUIRE_LICENSE: 'true' }), (e) => e instanceof InputError && e.code === 'unlicensed');
  assert.equal(requireLicense({ environmentType: 'DEVELOPMENT' }, { LINKGUARD_REQUIRE_LICENSE: 'true' }), 'development');
  assert.equal(requireLicense({ environmentType: 'STAGING' }, { LINKGUARD_REQUIRE_LICENSE: 'true' }), 'development');
});

test('rovo: createDefaultTwgClient lazily invokes api.asUser().requestTeamworkGraph', async () => {
  const seen = [];
  const loader = async () => ({
    default: {
      asUser: () => ({
        async requestTeamworkGraph(query, variables) {
          seen.push({ query, variables });
          return { status: 200, json: async () => ({ data: {} }) };
        },
      }),
    },
  });
  const client = createDefaultTwgClient(loader);
  const res = await client.requestTeamworkGraph('query Q { __typename }', { pageAri: 'ari:x' });
  assert.equal(res.status, 200);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].variables.pageAri, 'ari:x');

  const oldApiClient = createDefaultTwgClient(async () => ({ default: { asUser: () => ({}) } }));
  await assert.rejects(() => oldApiClient.requestTeamworkGraph('q', {}), /unavailable/);
});

// ---------------------------------------------------------------------------
// 2. All 4 Rovo / MCP action handlers (LLM inputs + Confluence context fallback)
// ---------------------------------------------------------------------------

test('rovo: audit-space-health scans space with explicit spaceKey and community tier', async () => {
  const { handlers, context } = setupRovo();
  const res = await handlers.rovoAuditSpace({ spaceKey: 'ENG', staleDays: 180 }, context);
  assert.equal(res.ok, true);
  assert.equal(res.action, 'audit-space-health');
  assert.equal(res.spaceKey, 'ENG');
  assert.equal(res.tier, 'community');
  assert.equal(res.summary.pages, 16);
  assert.ok(Buffer.byteLength(JSON.stringify(res), 'utf8') < ROVO_MAX_RESPONSE_BYTES);
});

test('rovo: audit-space-health falls back deterministically to payload.context.confluence.spaceKey', async () => {
  const { handlers, context } = setupRovo();
  const res = await handlers.rovoAuditSpace({ context: { confluence: { spaceKey: 'HR' } } }, context);
  assert.equal(res.ok, true);
  assert.equal(res.spaceKey, 'HR');
  assert.equal(res.summary.pages, 6);
});

test('rovo: inspect-page-context combines Confluence findings, Teamwork Graph owners, and blast radius', async () => {
  const { handlers, context, twgClient } = setupRovo();
  const res = await handlers.rovoInspectPage({ pageId: '1002' }, context);
  assert.equal(res.ok, true);
  assert.equal(res.action, 'inspect-page-context');
  assert.equal(res.title, 'Deploy Runbook');
  assert.equal(res.teamworkGraph.twgStatus, 'ok');
  assert.deepEqual(res.teamworkGraph.owners.map((o) => o.displayName), ['Maya Lin']);
  assert.equal(res.blastRadius.tier, 'critical');
  assert.ok(res.blastRadius.blastRadiusScore > 50);
  assert.equal(twgClient.calls.length, 5);
});

test('rovo: inspect-page-context falls back to payload.context.confluence.contentId and degrades when TWG unavailable', async () => {
  const { handlers, context } = setupRovo({ twgClient: null });
  const res = await handlers.rovoInspectPage({ context: { confluence: { contentId: '1004' } } }, context);
  assert.equal(res.ok, true);
  assert.equal(res.pageId, '1004');
  assert.equal(res.teamworkGraph.twgStatus, 'unavailable');
  assert.ok(res.blastRadius.blastRadiusScore > 0);
});

test('rovo: plan-safe-link-fix handles renameTitle, moveSpace, and replaceUrlPrefix as read-only dry runs', async () => {
  const { handlers, context, viewerClient } = setupRovo();
  const rename = await handlers.rovoPlanLinkFix({
    operationType: 'renameTitle', from: 'Staging Setup', to: 'Staging Environment Setup',
    context: { confluence: { spaceKey: 'ENG' } },
  }, context);
  assert.equal(rename.ok, true);
  assert.equal(rename.dryRun, true);
  assert.equal(rename.summary.pagesChanged, 2);
  assert.equal(rename.rollbackDigests.length, 2);
  assert.match(rename.rollbackDigests[0].beforeSha256, /^[0-9a-f]{64}$/);

  const move = await handlers.rovoPlanLinkFix({
    operationType: 'moveSpace', from: 'SUP', to: 'ENG', titles: 'Triage Guide, Release Notes',
  }, context);
  assert.equal(move.ok, true);
  assert.equal(move.dryRun, true);

  const prefix = await handlers.rovoPlanLinkFix({
    operationType: 'replaceUrlPrefix', spaceKey: 'HR',
    from: 'https://wiki.acme-corp.example', to: 'https://docs.acme-corp.example',
  }, context);
  assert.equal(prefix.ok, true);
  assert.ok(prefix.summary.pagesChanged >= 1);
  assert.equal(typeof viewerClient.put, 'undefined');
});

test('rovo: find-stale-doc-owners ranks highest blast-radius defective pages with TWG owners and teams', async () => {
  const { handlers, context } = setupRovo();
  const res = await handlers.rovoFindStaleOwners({ context: { confluence: { spaceKey: 'ENG' } }, limit: 4 }, context);
  assert.equal(res.ok, true);
  assert.equal(res.action, 'find-stale-doc-owners');
  assert.equal(res.rankedPages.length, 4);
  for (let i = 1; i < res.rankedPages.length; i++) {
    assert.ok(res.rankedPages[i - 1].blastRadiusScore >= res.rankedPages[i].blastRadiusScore);
  }
  const incident = res.rankedPages.find((p) => p.pageId === '1004');
  const deploy = res.rankedPages.find((p) => p.pageId === '1002');
  assert.ok(incident || deploy, 'high-risk ENG runbooks appear in top 4');
});

// ---------------------------------------------------------------------------
// 3. Adversarial Security, Validation & Payload Cap Tests
// ---------------------------------------------------------------------------

test('rovo: rejects spoofed caller identity parameters in LLM payloads across all 4 handlers', async () => {
  const { handlers, context, viewerClient, twgClient } = setupRovo();
  const spoofPayloads = [
    { spaceKey: 'ENG', accountId: 'victim-admin-999' },
    { spaceKey: 'ENG', caller: 'victim-admin-999' },
    { spaceKey: 'ENG', userId: 'victim-admin-999' },
    { spaceKey: 'ENG', license: { active: true } },
  ];
  for (const bad of spoofPayloads) {
    assert.equal((await handlers.rovoAuditSpace(bad, context)).error.code, 'forbidden-identity-param');
    assert.equal((await handlers.rovoInspectPage({ ...bad, pageId: '1002' }, context)).error.code, 'forbidden-identity-param');
    assert.equal((await handlers.rovoPlanLinkFix({ ...bad, operationType: 'renameTitle', from: 'A', to: 'B' }, context)).error.code, 'forbidden-identity-param');
    assert.equal((await handlers.rovoFindStaleOwners(bad, context)).error.code, 'forbidden-identity-param');
  }
  assert.deepEqual(viewerClient.calls, []);
  assert.deepEqual(twgClient.calls, []);
});

test('rovo: refuses unauthenticated calls even when payload supplies accountId', async () => {
  const { handlers, viewerClient } = setupRovo();
  const noAuth = { cloudId: DEMO_CLOUD_ID, environmentType: 'PRODUCTION' };
  assert.equal((await handlers.rovoAuditSpace({ spaceKey: 'ENG' }, noAuth)).error.code, 'access-denied');
  assert.equal((await handlers.rovoAuditSpace({ spaceKey: 'ENG', accountId: 'spoofed' }, noAuth)).error.code, 'forbidden-identity-param');
  assert.deepEqual(viewerClient.calls, []);
});

test('rovo: enforces strict LINKGUARD_REQUIRE_LICENSE=true and inactive license denial in action handlers', async () => {
  const { handlers, context, viewerClient } = setupRovo({ env: { LINKGUARD_REQUIRE_LICENSE: 'true' } });
  assert.equal((await handlers.rovoAuditSpace({ spaceKey: 'ENG' }, context)).error.code, 'unlicensed');
  const { handlers: sharing } = setupRovo({ env: {} });
  assert.equal((await sharing.rovoAuditSpace({ spaceKey: 'ENG' }, { ...context, license: { active: false } })).error.code, 'unlicensed');
  assert.deepEqual(viewerClient.calls, []);
});

test('rovo: validates malformed LLM inputs across all 4 handlers without throwing', async () => {
  const { handlers, context } = setupRovo();
  assert.equal((await handlers.rovoAuditSpace({ spaceKey: '../secret' }, context)).error.code, 'bad-space-key');
  assert.equal((await handlers.rovoAuditSpace({ spaceKey: 'ENG', staleDays: 99999 }, context)).error.code, 'bad-stale-days');
  assert.equal((await handlers.rovoInspectPage({ pageId: '1002; DROP TABLE' }, context)).error.code, 'bad-page-id');
  assert.equal((await handlers.rovoPlanLinkFix({ spaceKey: 'ENG', operationType: 'deleteAll', from: 'a', to: 'b' }, context)).error.code, 'bad-operation');
  assert.equal((await handlers.rovoPlanLinkFix({ spaceKey: 'ENG', operationType: 'renameTitle', from: '', to: 'b' }, context)).error.code, 'bad-from');
  assert.equal((await handlers.rovoFindStaleOwners({ spaceKey: 'ENG', limit: 99 }, context)).error.code, 'bad-limit');
  assert.equal((await handlers.rovoFindStaleOwners({ spaceKey: 'ENG', limit: 0 }, context)).error.code, 'bad-limit');
});

test('rovo: capRovoResponse and action handlers guarantee serialized output strictly under 100 KB', async () => {
  const oversized = {
    ok: true,
    action: 'audit-space-health',
    summary: { pages: 500 },
    findings: Array.from({ length: 400 }, (_, i) => ({ id: `f-${i}`, message: 'X'.repeat(500) })),
  };
  assert.ok(Buffer.byteLength(JSON.stringify(oversized), 'utf8') > ROVO_MAX_RESPONSE_BYTES);
  const capped = capRovoResponse(oversized);
  assert.equal(capped.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(capped), 'utf8') < ROVO_MAX_RESPONSE_BYTES);

  // Also test end-to-end with huge synthetic pages in rovoAuditSpace
  const hugePages = Array.from({ length: 40 }, (_, i) => ({
    id: String(5000 + i), spaceKey: 'ENG', title: `Huge Page ${i} ${'T'.repeat(120)}`,
    lastModified: '2023-01-01T00:00:00Z',
    body: `<p>${Array.from({ length: 20 }, (__, j) => `<ac:link><ri:page ri:content-title="Missing Target ${i}-${j} ${'M'.repeat(80)}" /></ac:link>`).join('')}</p>`,
  }));
  const { handlers, context } = setupRovo({ confluence: { pages: hugePages } });
  const res = await handlers.rovoAuditSpace({ spaceKey: 'ENG' }, context);
  assert.equal(res.ok, true);
  assert.ok(Buffer.byteLength(JSON.stringify(res), 'utf8') < ROVO_MAX_RESPONSE_BYTES);
});

test('rovo: getPageTeamworkContext resolver extracts cloudId from installContext and degrades cleanly if missing', async () => {
  const { resolvers } = setupRovo();
  const fromInstall = await resolvers.getPageTeamworkContext({
    payload: { pageId: '1002' },
    context: { accountId: 'reader', environmentType: 'PRODUCTION', installContext: `ari:cloud:confluence::site/${DEMO_CLOUD_ID}` },
  });
  assert.equal(fromInstall.ok, true);
  assert.equal(fromInstall.twgStatus, 'ok');
  assert.equal(fromInstall.owners[0].displayName, 'Maya Lin');

  const noCloud = await resolvers.getPageTeamworkContext({
    payload: { pageId: '1002' },
    context: { accountId: 'reader', environmentType: 'PRODUCTION' },
  });
  assert.equal(noCloud.ok, true);
  assert.equal(noCloud.twgStatus, 'unavailable');
});

test('rovo: empty-string optional inputs fall back to payload.context.confluence, plus host and cloudId fallbacks', async () => {
  const { handlers, context } = setupRovo();
  const { siteUrl, cloudId, ...minimalCtx } = context;
  const audited = await handlers.rovoAuditSpace({
    spaceKey: '   ',
    context: { confluence: { spaceKey: 'HR', url: 'https://acme.atlassian.net/wiki/spaces/HR/pages/2001/People' } },
  }, minimalCtx);
  assert.equal(audited.ok, true);
  assert.equal(audited.spaceKey, 'HR');

  const inspected = await handlers.rovoInspectPage({
    pageId: '',
    context: { cloudId: DEMO_CLOUD_ID, confluence: { contentId: '1002', url: 'https://acme.atlassian.net/wiki/spaces/ENG/pages/1002' } },
  }, minimalCtx);
  assert.equal(inspected.ok, true);
  assert.equal(inspected.pageId, '1002');
  assert.equal(inspected.teamworkGraph.twgStatus, 'ok');
  assert.equal(inspected.teamworkGraph.owners[0].displayName, 'Maya Lin');
});

test('rovo: capRovoResponse caps oversized last-resort summary objects and strings under 100 KB', () => {
  const hugeObj = capRovoResponse({ ok: true, action: 'audit-space-health', summary: { pad: 'z'.repeat(150_000) } });
  assert.equal(hugeObj.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(hugeObj), 'utf8') <= ROVO_MAX_RESPONSE_BYTES);

  const hugeStr = capRovoResponse({ ok: true, action: 'audit-space-health', summary: 's'.repeat(150_000) });
  assert.equal(hugeStr.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(hugeStr), 'utf8') <= ROVO_MAX_RESPONSE_BYTES);
});

test('rovo: view-model helpers format community tier, MCP endpoint, Rovo prompts, TWG summary, and risk ranking', () => {
  assert.equal(licenseLabel('community'), 'Community / Sharing installation');
  assert.equal(mcpEndpointFor(DEMO_CLOUD_ID), `https://mcp.atlassian.com/forge/${DEMO_CLOUD_ID}`);
  assert.equal(mcpEndpointFor('bad/id'), 'https://mcp.atlassian.com/forge/<appId>');
  assert.match(rovoPromptForPage({ pageId: '1002', title: 'Deploy Runbook', spaceKey: 'ENG' }), /Deploy Runbook/);
  assert.equal(summarizeTwgContext(null).status, 'unavailable');
  assert.equal(summarizeTwgContext(teamworkGraphByPageId['1002']).ownersText, 'Maya Lin');
  const qErr = summarizeTwgContext({ twgStatus: 'query-error', warnings: ['confluencePageOwners: FieldUndefined'] });
  assert.equal(qErr.status, 'query-error');
  assert.equal(qErr.appearance, 'removed');
  assert.equal(qErr.warning, 'confluencePageOwners: FieldUndefined');
  const analysis = analyzeSite({ spaces: FIX_SPACES, pages: FIX_PAGES, now: AS_OF, siteHosts: SITE_HOSTS });
  const top = rankTopRiskPages(analysis, teamworkGraphByPageId, 5);
  assert.equal(top.length, 5);
  assert.ok(top[0].blastRadiusScore >= top[1].blastRadiusScore);
});

// ---------------------------------------------------------------------------
// 4. Real Source-Level Mutation Killers (>= 10 mutants verified live)
// ---------------------------------------------------------------------------

async function withMutatedModule(relPath, target, replacement, check) {
  const absPath = path.join(root, relPath);
  const original = fs.readFileSync(absPath, 'utf8');
  assert.ok(original.includes(target), `mutation target missing in ${relPath}: ${target}`);
  let mutated = original.replace(target, replacement);
  // Rewrite relative ESM imports to absolute file:// URLs so the temp mutant loads cleanly.
  const srcDir = path.dirname(absPath);
  mutated = mutated.replace(/(from\s+['"])(\.[^'"]+)(['"])/g, (_m, pre, rel, post) => {
    const resolved = pathToFileURL(path.resolve(srcDir, rel)).href;
    return `${pre}${resolved}${post}`;
  });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lg-mut-'));
  const tmpFile = path.join(tmpDir, 'mutant.mjs');
  fs.writeFileSync(tmpFile, mutated, 'utf8');
  try {
    const mod = await import(`${pathToFileURL(tmpFile).href}?t=${Date.now()}_${Math.random()}`);
    await check(mod);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('mutation killer 1: disabling LINKGUARD_REQUIRE_LICENSE strict env check is caught', async () => {
  await withMutatedModule(
    'src/index.js',
    "if (env?.LINKGUARD_REQUIRE_LICENSE === 'true') {",
    'if (false) {',
    async (mod) => {
      let threw = false;
      try { mod.requireLicense({ environmentType: 'PRODUCTION' }, { LINKGUARD_REQUIRE_LICENSE: 'true' }); }
      catch { threw = true; }
      assert.equal(threw, false, 'mutant fails to enforce strict license mode (killed by strict-env test)');
    },
  );
});

test('mutation killer 2: bypassing license.active === true check when license is present is caught', async () => {
  await withMutatedModule(
    'src/index.js',
    'if (license.active === true) {',
    'if (license.active !== undefined) {',
    async (mod) => {
      const tier = mod.requireLicense({ environmentType: 'PRODUCTION', license: { active: false } }, {});
      assert.equal(tier, 'licensed', 'mutant erroneously allows inactive license (killed by inactive-license test)');
    },
  );
});

test('mutation killer 3: disabling spoofed caller identity check in Rovo handlers is caught', async () => {
  await withMutatedModule(
    'src/index.js',
    'assertNoSpoofedIdentity(safePayload);',
    '/* mutant removed identity check */',
    async (mod) => {
      const handlers = mod.createRovoActionHandlers({
        confluenceClient: createMockConfluence(), viewerClient: createMockConfluence(),
        storageClient: createMockStorage(), twgClient: createMockTwg(), env: {}, now: () => FIXED_NOW, sleep: noSleep(),
      });
      const res = await handlers.rovoAuditSpace({ spaceKey: 'ENG', accountId: 'spoofed' }, { accountId: 'real', environmentType: 'PRODUCTION' });
      assert.equal(res.ok, true, 'mutant accepts spoofed payload.accountId (killed by spoofed-identity test)');
    },
  );
});

test('mutation killer 4: removing 100 KB capRovoResponse guard is caught', async () => {
  await withMutatedModule(
    'src/index.js',
    'if (byteLength(JSON.stringify(response)) <= maxBytes) return response;',
    'return response;',
    async (mod) => {
      const huge = { ok: true, findings: Array.from({ length: 400 }, (_, i) => ({ id: i, message: 'A'.repeat(500) })) };
      const out = mod.capRovoResponse(huge);
      assert.ok(Buffer.byteLength(JSON.stringify(out), 'utf8') > mod.ROVO_MAX_RESPONSE_BYTES, 'mutant leaks >100 KB payload (killed by cap test)');
    },
  );
});

test('mutation killer 5: weakening validateCloudId GraphQL metacharacter check is caught', async () => {
  await withMutatedModule(
    'src/engine/twg-context.mjs',
    'if (!value || PROTO_KEYS.has(value) || CONTROL_OR_GQL_RE.test(value) || !pattern.test(value)) {',
    'if (!value) {',
    async (mod) => {
      const injected = mod.buildPageAri('11111111"}\nmutation{}', '1002');
      assert.match(injected, /mutation/, 'mutant allows GraphQL injection in ARI (killed by validator test)');
    },
  );
});

test('mutation killer 6: dropping owner-gap +10 urgency bonus in Context Blast Radius is caught', async () => {
  await withMutatedModule(
    'src/engine/twg-context.mjs',
    'const ownerGapBonus = ownerGap ? 10 : 0;',
    'const ownerGapBonus = 0;',
    async (mod) => {
      const unowned = mod.computeContextBlastRadius({
        page: { id: '1', spaceKey: 'ENG', title: 'X' },
        health: { inbound: 0, brokenLinks: 1 }, findings: [{ type: 'broken-link', severity: 'high' }],
        twgContext: { twgStatus: 'ok', owners: [], linkedPages: [] },
      });
      assert.equal(unowned.blastRadiusScore, 15, 'mutant drops +10 owner-gap bonus (killed by blast-radius test)');
    },
  );
});

test('mutation killer 7: removing connectivity multiplier ceiling (cap at 3) is caught', async () => {
  await withMutatedModule(
    'src/engine/twg-context.mjs',
    'const connectivityMultiplier = Math.round((1 + Math.min(3, (inboundLinks * 0.25) + (twgLinkedPages * 0.35))) * 100) / 100;',
    'const connectivityMultiplier = Math.round((1 + (inboundLinks * 0.25) + (twgLinkedPages * 0.35)) * 100) / 100;',
    async (mod) => {
      const extreme = mod.computeContextBlastRadius({
        page: { id: '1', spaceKey: 'ENG', title: 'Hub' },
        health: { inbound: 500, brokenLinks: 1 }, findings: [{ type: 'broken-link', severity: 'high' }],
        twgContext: { twgStatus: 'ok', owners: [{ accountId: 'a', displayName: 'A' }], linkedPages: [] },
      });
      assert.ok(extreme.connectivityMultiplier > 4, 'mutant breaks multiplier cap (killed by cap test)');
    },
  );
});

test('mutation killer 8: returning ok instead of empty-or-scope-ungranted on empty TWG response is caught', async () => {
  await withMutatedModule(
    'src/engine/twg-context.mjs',
    "twgStatus = 'empty-or-scope-ungranted';",
    "twgStatus = 'ok';",
    async (mod) => {
      const res = await mod.fetchPageTeamworkContext({
        cloudId: DEMO_CLOUD_ID, pageId: '1002',
        twgClient: async () => ({ data: {} }),
      });
      assert.equal(res.twgStatus, 'ok', 'mutant masks ungranted/empty TWG as ok (killed by fail-closed test)');
    },
  );
});

test('mutation killer 9: breaking clean-page zero blast-radius invariant is caught', async () => {
  await withMutatedModule(
    'src/engine/twg-context.mjs',
    'const blastRadiusScore = baseDefectWeight === 0 ? 0 : Math.round((baseDefectWeight * connectivityMultiplier) + ownerGapBonus);',
    'const blastRadiusScore = Math.round((baseDefectWeight * connectivityMultiplier) + 10);',
    async (mod) => {
      const clean = mod.computeContextBlastRadius({
        page: { id: '1', spaceKey: 'ENG', title: 'Clean' },
        health: { inbound: 5, brokenLinks: 0 }, findings: [],
        twgContext: { twgStatus: 'ok', owners: [], linkedPages: [] },
      });
      assert.notEqual(clean.blastRadiusScore, 0, 'mutant scores clean page > 0 (killed by clean-page test)');
    },
  );
});

test('mutation killer 10: allowing invalid rovoFindStaleOwners limit (> 20) is caught', async () => {
  await withMutatedModule(
    'src/index.js',
    'if (!Number.isInteger(n) || n < 1 || n > 20) throw new InputError(\'bad-limit\', \'limit must be a whole number from 1 to 20\');',
    'if (!Number.isInteger(n) || n < 1) throw new InputError(\'bad-limit\', \'limit must be >= 1\');',
    async (mod) => {
      const handlers = mod.createRovoActionHandlers({
        confluenceClient: createMockConfluence(), viewerClient: createMockConfluence(),
        storageClient: createMockStorage(), twgClient: createMockTwg(), env: {}, now: () => FIXED_NOW, sleep: noSleep(),
      });
      const res = await handlers.rovoFindStaleOwners({ spaceKey: 'ENG', limit: 99 }, { accountId: 'real', environmentType: 'PRODUCTION' });
      assert.equal(res.ok, true, 'mutant allows unbounded limit=99 (killed by limit-validation test)');
    },
  );
});
