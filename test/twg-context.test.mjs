import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateCloudId, validatePageId, validateSpaceId, buildPageAri, buildSpaceAri,
  TWG_QUERIES, fetchPageTeamworkContext, computeContextBlastRadius, rankBlastRadius,
  TwgValidationError,
} from '../src/engine/twg-context.mjs';

const CLOUD_ID = '11111111-2222-3333-4444-555555555555';

test('twg: buildPageAri and buildSpaceAri produce canonical Atlassian Confluence ARIs', () => {
  assert.equal(buildPageAri(CLOUD_ID, '1002'), `ari:cloud:confluence:${CLOUD_ID}:page/1002`);
  assert.equal(buildSpaceAri(CLOUD_ID, '10'), `ari:cloud:confluence:${CLOUD_ID}:space/10`);
  assert.equal(validateCloudId(CLOUD_ID), CLOUD_ID);
  assert.equal(validatePageId(1002), '1002');
  assert.equal(validateSpaceId('42'), '42');
});

test('twg: validators reject GraphQL metacharacters, control chars, traversal, and prototype keys', () => {
  for (const badCloud of ['', 'short', '__proto__', 'constructor', 'prototype', `${CLOUD_ID}"}`, `${CLOUD_ID}\nquery{}`, 'bad$var-123456', 'a/b/c/12345678', 'has space 12345']) {
    assert.throws(() => validateCloudId(badCloud), TwgValidationError, `cloudId ${JSON.stringify(badCloud)}`);
  }
  for (const badId of ['', 'abc', '1002}', '1002\n', '__proto__', 'constructor', '1002/../../admin', '123456789012345678901']) {
    assert.throws(() => validatePageId(badId), TwgValidationError, `pageId ${JSON.stringify(badId)}`);
    assert.throws(() => validateSpaceId(badId), TwgValidationError, `spaceId ${JSON.stringify(badId)}`);
  }
});

test('twg: TWG_QUERIES contains all 5 read-only root Query fields with inline fragments', () => {
  assert.match(TWG_QUERIES.pageOwners, /confluencePageOwners\(id:\s*\$pageAri/);
  assert.match(TWG_QUERIES.pageContributors, /confluencePageContributors\(id:\s*\$pageAri/);
  assert.match(TWG_QUERIES.pageCreator, /confluencePageCreator\(id:\s*\$pageAri/);
  assert.match(TWG_QUERIES.pageLinkedPages, /confluencePageLinkedConfluencePages\(id:\s*\$pageAri/);
  assert.match(TWG_QUERIES.spaceTeams, /atlassianTeamsBySpace\(spaceAri:\s*\$spaceAri/);
  for (const [name, q] of Object.entries(TWG_QUERIES)) {
    assert.ok(!/\bmutation\b/i.test(q), 'all TWG queries are read-only');
    assert.ok(!/graphStore/.test(q), `${name} must query root Query directly without graphStore wrapper`);
    assert.match(q, /\.\.\.\s*on\s+\w+/, `${name} must use inline fragment on union node`);
  }
});

test('twg: fetchPageTeamworkContext runs all 5 curated queries and deduplicates Relay edge nodes deterministically', async () => {
  const seen = [];
  const twgClient = {
    async requestTeamworkGraph(query, variables) {
      seen.push({ query, variables });
      if (query.includes('confluencePageOwners')) {
        return {
          status: 200,
          json: async () => ({
            data: {
              confluencePageOwners: {
                edges: [
                  { node: { __typename: 'AtlassianAccountUser', id: 'acc-2', name: 'Zara Chen' } },
                  { node: { __typename: 'AtlassianAccountUser', id: 'acc-1', name: 'Alex Kim' } },
                  { node: { __typename: 'AtlassianAccountUser', id: 'acc-1', name: 'Alex Kim' } },
                ],
              },
            },
          }),
        };
      }
      if (query.includes('confluencePageContributors')) {
        return {
          data: {
            confluencePageContributors: {
              edges: [
                { node: { __typename: 'AtlassianAccountUser', id: 'acc-3', name: 'Samira Haddad' } },
                { node: { __typename: 'AtlassianAccountUser', id: 'acc-3', name: 'Samira Haddad' } },
              ],
            },
          },
        };
      }
      if (query.includes('confluencePageCreator')) {
        return {
          data: {
            confluencePageCreator: {
              edges: [{ node: { __typename: 'AtlassianAccountUser', id: 'acc-1', name: 'Alex Kim' } }],
            },
          },
        };
      }
      if (query.includes('confluencePageLinkedConfluencePages')) {
        return {
          data: {
            confluencePageLinkedConfluencePages: {
              edges: [
                { node: { __typename: 'ConfluencePage', id: `ari:cloud:confluence:${CLOUD_ID}:page/1009`, title: 'Release Notes' } },
                { node: { __typename: 'ConfluencePage', id: `ari:cloud:confluence:${CLOUD_ID}:page/1001`, title: 'Engineering Home' } },
                { node: { __typename: 'ConfluencePage', id: `ari:cloud:confluence:${CLOUD_ID}:page/1001`, title: 'Engineering Home' } },
              ],
            },
          },
        };
      }
      if (query.includes('atlassianTeamsBySpace')) {
        return {
          data: {
            atlassianTeamsBySpace: {
              edges: [
                { node: { __typename: 'TeamV2', id: 'team-2', displayName: 'Reliability' } },
                { node: { __typename: 'TeamV2', id: 'team-1', displayName: 'Core Platform' } },
              ],
            },
          },
        };
      }
      return { data: {} };
    },
  };

  const out = await fetchPageTeamworkContext({ cloudId: CLOUD_ID, pageId: '1002', spaceId: '10', twgClient });
  assert.equal(seen.length, 5);
  assert.equal(out.twgStatus, 'ok');
  assert.equal(out.pageAri, `ari:cloud:confluence:${CLOUD_ID}:page/1002`);
  assert.equal(out.spaceAri, `ari:cloud:confluence:${CLOUD_ID}:space/10`);
  assert.deepEqual(out.owners.map((o) => o.displayName), ['Alex Kim', 'Zara Chen']);
  assert.deepEqual(out.contributors.map((c) => c.displayName), ['Samira Haddad']);
  assert.deepEqual(out.creator, { accountId: 'acc-1', displayName: 'Alex Kim' });
  assert.deepEqual(out.linkedPages.map((p) => p.id), ['1001', '1009']);
  assert.deepEqual(out.teams.map((t) => t.displayName), ['Core Platform', 'Reliability']);
  assert.deepEqual(out.warnings, []);
});

test('twg: omits atlassianTeamsBySpace when spaceId is not supplied', async () => {
  const queries = [];
  const twgClient = async (query) => {
    queries.push(query);
    return { data: { confluencePageOwners: { edges: [{ node: { __typename: 'AtlassianAccountUser', id: 'acc-1', name: 'Maya' } }] } } };
  };
  const out = await fetchPageTeamworkContext({ cloudId: CLOUD_ID, pageId: '1002', twgClient });
  assert.equal(queries.length, 4);
  assert.equal(out.spaceAri, null);
  assert.equal(out.twgStatus, 'ok');
  assert.deepEqual(out.teams, []);
});

test('twg: fails closed to empty-or-scope-ungranted on empty data or scope errors, and query-error on GraphQL validation errors', async () => {
  const emptyClient = { async query() { return { data: {} }; } };
  const empty = await fetchPageTeamworkContext({ cloudId: CLOUD_ID, pageId: '1002', spaceId: '10', twgClient: emptyClient });
  assert.equal(empty.twgStatus, 'empty-or-scope-ungranted');
  assert.deepEqual(empty.owners, []);

  const deniedClient = {
    async requestTeamworkGraph() {
      return { data: {}, errors: [{ message: 'Missing required scope read:graph:page:confluence' }] };
    },
  };
  const denied = await fetchPageTeamworkContext({ cloudId: CLOUD_ID, pageId: '1002', twgClient: deniedClient });
  assert.equal(denied.twgStatus, 'empty-or-scope-ungranted');
  assert.ok(denied.warnings.some((w) => w.includes('scope')));

  const schemaErrorClient = {
    async requestTeamworkGraph() {
      return { errors: [{ message: 'Validation error (FieldUndefined@[confluencePageOwners]) : Field is undefined' }] };
    },
  };
  const badSchema = await fetchPageTeamworkContext({ cloudId: CLOUD_ID, pageId: '1002', twgClient: schemaErrorClient });
  assert.equal(badSchema.twgStatus, 'query-error');
  assert.ok(badSchema.warnings[0].includes('FieldUndefined'));
});

test('twg: fails closed to empty-or-scope-ungranted on HTTP 403 responses', async () => {
  const forbidden = { async requestTeamworkGraph() { return { status: 403, json: async () => ({}) }; } };
  const out = await fetchPageTeamworkContext({ cloudId: CLOUD_ID, pageId: '1002', twgClient: forbidden });
  assert.equal(out.twgStatus, 'empty-or-scope-ungranted');
  assert.ok(out.warnings.length >= 4);
});

test('twg: fails closed to unavailable when twgClient is absent, throws, or times out', async () => {
  const noClient = await fetchPageTeamworkContext({ cloudId: CLOUD_ID, pageId: '1002' });
  assert.equal(noClient.twgStatus, 'unavailable');

  const broken = { async requestTeamworkGraph() { throw new Error('gateway down'); } };
  const failed = await fetchPageTeamworkContext({ cloudId: CLOUD_ID, pageId: '1002', twgClient: broken });
  assert.equal(failed.twgStatus, 'unavailable');
  assert.ok(failed.warnings.length >= 4);

  const hung = {
    async requestTeamworkGraph(_q, _v, { signal }) {
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true }));
    },
  };
  const timedOut = await fetchPageTeamworkContext({ cloudId: CLOUD_ID, pageId: '1002', twgClient: hung, timeoutMs: 25 });
  assert.equal(timedOut.twgStatus, 'unavailable');
  assert.ok(timedOut.warnings.some((w) => w.includes('timeout')));
});

test('twg: partial query failure still returns ok when another curated query resolves entities', async () => {
  const partialClient = async (query) => {
    if (query.includes('confluencePageOwners')) {
      return { data: { confluencePageOwners: { edges: [{ node: { __typename: 'AtlassianAccountUser', id: 'acc-1', name: 'Maya' } }] } } };
    }
    throw new Error('transient error');
  };
  const out = await fetchPageTeamworkContext({ cloudId: CLOUD_ID, pageId: '1002', twgClient: partialClient });
  assert.equal(out.twgStatus, 'ok');
  assert.equal(out.owners.length, 1);
  assert.ok(out.warnings.length >= 1);
});

test('twg: strips control characters and ignores prototype-polluting node keys during normalization', async () => {
  const hostile = async (query) => {
    if (query.includes('confluencePageOwners')) {
      return {
        data: {
          confluencePageOwners: {
            edges: [
              { node: { __typename: 'AtlassianAccountUser', id: '__proto__', name: 'Bad' } },
              { node: { __typename: 'AtlassianAccountUser', id: 'acc-1', name: 'Maya\x00\x07 Lin' } },
            ],
          },
        },
      };
    }
    return { data: {} };
  };
  const out = await fetchPageTeamworkContext({ cloudId: CLOUD_ID, pageId: '1002', twgClient: hostile });
  assert.deepEqual(out.owners, [{ accountId: 'acc-1', displayName: 'Maya Lin' }]);
});

test('twg: computeContextBlastRadius returns 0 for clean pages even with high connectivity', () => {
  const clean = computeContextBlastRadius({
    page: { id: '1001', spaceKey: 'ENG', title: 'Home' },
    health: { inbound: 12, brokenLinks: 0, brokenAnchors: 0, unsafeLinks: 0, stale: false },
    findings: [],
    twgContext: { twgStatus: 'ok', owners: [], linkedPages: [{ id: '2' }, { id: '3' }], teams: [] },
  });
  assert.equal(clean.blastRadiusScore, 0);
  assert.equal(clean.tier, 'none');
  assert.equal(clean.ownerGap, false);
});

test('twg: computeContextBlastRadius weights defects, connectivity multiplier cap, and owner-gap bonus', () => {
  const owned = computeContextBlastRadius({
    page: { id: '1002', spaceKey: 'ENG', title: 'Deploy Runbook' },
    health: { inbound: 4, brokenLinks: 1, brokenAnchors: 1, stale: true },
    findings: [
      { type: 'broken-link', severity: 'high' },
      { type: 'broken-anchor', severity: 'medium' },
      { type: 'stale-page', severity: 'high' },
    ],
    twgContext: {
      twgStatus: 'ok',
      owners: [{ accountId: 'acc-1', displayName: 'Maya Lin' }],
      linkedPages: [{ id: '1' }, { id: '2' }],
      teams: [{ id: 't1', displayName: 'SRE' }],
    },
  });
  // base = 15 + 8 + 20 = 43; mult = 1 + (4*0.25 + 2*0.35) = 2.7; owned = round(43 * 2.7) = 116
  assert.equal(owned.baseDefectWeight, 43);
  assert.equal(owned.connectivityMultiplier, 2.7);
  assert.equal(owned.ownerGap, false);
  assert.equal(owned.blastRadiusScore, 116);
  assert.equal(owned.tier, 'critical');

  const unowned = computeContextBlastRadius({
    page: { id: '1004', spaceKey: 'ENG', title: 'Incident Runbook' },
    health: { inbound: 4, brokenLinks: 1, brokenAnchors: 1, stale: true },
    findings: [
      { type: 'broken-link', severity: 'high' },
      { type: 'broken-anchor', severity: 'medium' },
      { type: 'stale-page', severity: 'high' },
    ],
    twgContext: { twgStatus: 'ok', owners: [], linkedPages: [{ id: '1' }, { id: '2' }], teams: [] },
  });
  assert.equal(unowned.ownerGap, true);
  assert.equal(unowned.ownerGapBonus, 10);
  assert.equal(unowned.blastRadiusScore, owned.blastRadiusScore + 10);
});

test('twg: connectivity multiplier caps at 4.0 (1 + 3.0) for extreme fan-in pages', () => {
  const extreme = computeContextBlastRadius({
    page: { id: '1001', spaceKey: 'ENG', title: 'Hub' },
    health: { inbound: 500, brokenLinks: 1 },
    findings: [{ type: 'broken-link', severity: 'high' }],
    twgContext: { twgStatus: 'ok', owners: [{ accountId: 'a', displayName: 'A' }], linkedPages: Array.from({ length: 50 }, (_, i) => ({ id: String(i) })) },
  });
  assert.equal(extreme.connectivityMultiplier, 4);
  assert.equal(extreme.blastRadiusScore, 60);
});

test('twg: rankBlastRadius is strictly deterministic regardless of input order', () => {
  const a = computeContextBlastRadius({
    page: { id: '2', spaceKey: 'ENG', title: 'Beta' },
    health: { inbound: 1, brokenLinks: 1 }, findings: [{ type: 'broken-link', severity: 'high' }],
    twgContext: { twgStatus: 'ok', owners: [{ accountId: '1', displayName: 'A' }], linkedPages: [] },
  });
  const b = computeContextBlastRadius({
    page: { id: '1', spaceKey: 'ENG', title: 'Alpha' },
    health: { inbound: 1, brokenLinks: 1 }, findings: [{ type: 'broken-link', severity: 'high' }],
    twgContext: { twgStatus: 'ok', owners: [{ accountId: '1', displayName: 'A' }], linkedPages: [] },
  });
  const c = computeContextBlastRadius({
    page: { id: '3', spaceKey: 'ENG', title: 'Critical' },
    health: { inbound: 5, unsafeLinks: 2 }, findings: [{ type: 'unsafe-link', severity: 'high' }, { type: 'unsafe-link', severity: 'high' }],
    twgContext: { twgStatus: 'ok', owners: [], linkedPages: [{ id: '9' }] },
  });
  assert.deepEqual(rankBlastRadius([a, b, c]).map((x) => x.pageId), ['3', '1', '2']);
  assert.deepEqual(rankBlastRadius([c, a, b]).map((x) => x.pageId), ['3', '1', '2']);
});
