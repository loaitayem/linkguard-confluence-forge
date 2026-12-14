import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { sha256Portable, sha256Backend, planRewrite, applyPlan, rollbackAll, rollbackBody, applyEdits, unifiedDiff, sha256, RollbackError, PLAN_SCHEMA, ROLLBACK_SCHEMA } from '../src/engine/rewrite-planner.mjs';
import { analyzeSite } from '../src/engine/graph-analyzer.mjs';
import { spaces, pages, AS_OF, SITE_HOSTS, demoOperations } from '../demo/fixture.mjs';

const bodiesOf = (list) => new Map(list.map((p) => [p.id, p.body]));
const plan = (operations, list = pages) => planRewrite({ pages: list, spaces, operations, now: AS_OF, siteHosts: SITE_HOSTS });
const mk = (id, title, body, spaceKey = 'S') => ({ id, title, spaceKey, body });

test('rewrite: every demo operation applies and rolls back to byte-identical bodies', () => {
  for (const [name, op] of Object.entries(demoOperations)) {
    const p = plan([op]);
    const original = bodiesOf(pages);
    const { bodies, refused } = applyPlan(p, original);
    assert.equal(refused.length, 0, `${name}: nothing refused`);
    assert.ok(bodies.size > 0, `${name}: changes something`);
    const applied = new Map(original);
    for (const [id, body] of bodies) { assert.notEqual(body, original.get(id)); applied.set(id, body); }
    const restored = rollbackAll(p.rollback, applied);
    for (const [id, body] of restored) assert.equal(body, original.get(id), `${name}: page ${id} restored byte for byte`);
  }
});

test('rewrite: plan is deterministic and independent of page order', () => {
  const a = JSON.stringify(plan([demoOperations.renameTitle, demoOperations.replaceUrlPrefix]));
  const b = JSON.stringify(plan([demoOperations.renameTitle, demoOperations.replaceUrlPrefix], [...pages].reverse()));
  assert.equal(a, b);
  assert.equal(JSON.parse(a).schema, PLAN_SCHEMA);
  assert.equal(JSON.parse(a).rollback.schema, ROLLBACK_SCHEMA);
});

test('rewrite: rename repairs broken links and the audit confirms it', () => {
  const before = analyzeSite({ spaces, pages, now: AS_OF, siteHosts: SITE_HOSTS });
  const p = plan([demoOperations.repairTitle]);
  const { bodies } = applyPlan(p, bodiesOf(pages));
  const next = pages.map((x) => ({ ...x, body: bodies.get(x.id) ?? x.body }));
  const after = analyzeSite({ spaces, pages: next, now: AS_OF, siteHosts: SITE_HOSTS });
  assert.equal(before.summary.brokenLinks - after.summary.brokenLinks, 2);
});

test('rewrite: plan digests record the exact before and after SHA-256 of each patched page', () => {
  const p = plan([demoOperations.renameTitle]);
  const original = bodiesOf(pages);
  const { bodies } = applyPlan(p, original);
  for (const page of p.pages.filter((x) => x.status === 'patch')) {
    assert.equal(page.beforeSha256, sha256(original.get(page.id)));
    assert.equal(page.afterSha256, sha256(bodies.get(page.id)));
    assert.match(page.beforeSha256, /^[0-9a-f]{64}$/);
    assert.match(page.diff, /^--- /m);
    assert.match(page.diff, /^\+\+\+ /m);
  }
  assert.equal(p.rollback.pages.length, p.summary.pagesChanged);
});

test('rewrite: unified diff marks the minimal change and nothing else', () => {
  const d = unifiedDiff('a\nb\nc\n', 'a\nB\nc\n');
  assert.match(d, /^-b$/m);
  assert.match(d, /^\+B$/m);
  assert.equal(d.split('\n').filter((l) => l.startsWith('-') && !l.startsWith('---')).length, 1);
  assert.equal(unifiedDiff('same\n', 'same\n'), '');
});

test('rewrite: refuses ambiguous, missing and colliding rename targets', () => {
  const dupes = [mk('1', 'Home', '<ac:link><ri:page ri:content-title="Guide" /></ac:link>'), mk('2', 'Guide', ''), mk('3', 'guide', '')];
  const p1 = plan([{ op: 'renameTitle', spaceKey: 'S', from: 'Guide', to: 'Manual' }], dupes);
  assert.equal(p1.summary.pagesChanged, 0);
  assert.ok(p1.conflicts.length >= 1);
  const p2 = plan([{ op: 'renameTitle', spaceKey: 'ENG', from: 'No Such Page', to: 'X' }]);
  assert.deepEqual(p2.conflicts.map((c) => c.code), ['source-not-found']);
  const p3 = plan([{ op: 'renameTitle', spaceKey: 'ENG', from: 'Deploy Runbook', to: 'Onboarding Guide' }]);
  assert.deepEqual(p3.conflicts.map((c) => c.code), ['target-title-exists']);
  const p4 = plan([{ op: 'explode' }]);
  assert.deepEqual(p4.conflicts.map((c) => c.code), ['unknown-operation']);
  for (const x of [p2, p3, p4]) assert.equal(x.summary.pagesChanged, 0);
});

test('rewrite: moveSpace refuses a move that would create a title collision and keeps the rest', () => {
  const p = plan([demoOperations.moveSpace]);
  assert.ok(p.conflicts.some((c) => c.code === 'title-exists-in-target' && /Release Notes/.test(c.message)));
  assert.ok(p.summary.pagesChanged > 0);
  const text = p.pages.filter((x) => x.status === 'patch').map((x) => x.diff).join('\n');
  assert.match(text, /ri:space-key="ENG"/);
});

test('rewrite: overlapping edits are refused and the page is left untouched', () => {
  const body = '<p><a href="https://old.example/docs/page">x</a></p>';
  const list = [mk('1', 'Home', body)];
  const p = plan([
    { op: 'replaceUrlPrefix', from: 'https://old.example', to: 'https://new.example' },
    { op: 'replaceUrlPrefix', from: 'https://old.example/docs', to: 'https://other.example/d' },
  ], list);
  assert.equal(p.summary.pagesRefused, 1);
  assert.equal(p.summary.pagesChanged, 0);
  assert.ok(p.conflicts.some((c) => c.code === 'overlapping-edits'));
  assert.equal(applyPlan(p, bodiesOf(list)).bodies.size, 0);
  assert.throws(() => applyEdits('abcdef', [{ start: 1, end: 4, text: 'x' }, { start: 3, end: 5, text: 'y' }]), /overlapping/);
});

test('rewrite: replaceUrlPrefix is entity aware and respects path boundaries', () => {
  const body = '<p><a href="https://old.example/a?x=1&amp;y=2">one</a> <a href="https://old.example.evil/a">two</a> <a href="https://old.example">three</a></p>';
  const list = [mk('1', 'Home', body)];
  const p = plan([{ op: 'replaceUrlPrefix', from: 'https://old.example', to: 'https://new.example' }], list);
  const { bodies } = applyPlan(p, bodiesOf(list));
  const out = bodies.get('1');
  assert.ok(out.includes('href="https://new.example/a?x=1&amp;y=2"'), 'entity in the tail is untouched');
  assert.ok(out.includes('href="https://old.example.evil/a"'), 'lookalike host is not rewritten');
  assert.ok(out.includes('href="https://new.example"'));
  assert.ok(p.skipped.some((s) => s.code === 'prefix-not-at-boundary'));
  assert.equal(rollbackAll(p.rollback, new Map([['1', out]])).get('1'), body);
});

test('rewrite: dangerous or broad prefixes and unsafe replacement schemes are refused', () => {
  const list = [mk('1', 'Home', '<a href="https://x.example/a">x</a>')];
  assert.ok(plan([{ op: 'replaceUrlPrefix', from: 'h', to: 'https://y.example' }], list).conflicts.some((c) => c.code === 'prefix-too-broad'));
  assert.ok(plan([{ op: 'replaceUrlPrefix', from: 'https://x.example', to: 'javascript:alert(1)' }], list).conflicts.some((c) => c.code === 'unsafe-target-scheme'));
  assert.ok(plan([{ op: 'replaceUrlPrefix', from: 'https://x.example', to: 'https://x.example' }], list).conflicts.some((c) => c.code === 'no-change'));
});

test('rewrite: titles with entities and quotes are encoded correctly in the patch', () => {
  const list = [mk('1', 'Home', `<ac:link><ri:page ri:content-title='Q&amp;A "Notes"' /></ac:link>`), mk('2', 'Q&A "Notes"', '')];
  const p = plan([{ op: 'renameTitle', spaceKey: 'S', from: 'Q&A "Notes"', to: `R&D <draft> & it's` }], list);
  assert.equal(p.summary.pagesChanged, 1);
  const out = applyPlan(p, bodiesOf(list)).bodies.get('1');
  assert.ok(out.includes('&amp;') && out.includes('&lt;draft&gt;'), out);
  assert.equal(rollbackAll(p.rollback, new Map([['1', out]])).get('1'), list[0].body);
});

test('rewrite: apply refuses a page that changed after planning; rollback refuses a drifted page', () => {
  const p = plan([demoOperations.renameTitle]);
  const original = bodiesOf(pages);
  const id = p.pages.find((x) => x.status === 'patch').id;
  const drifted = new Map(original); drifted.set(id, original.get(id) + '<p>edited meanwhile</p>');
  const r = applyPlan(p, drifted);
  assert.ok(r.refused.some((x) => x.pageId === id && x.code === 'digest-mismatch'));
  assert.ok(!r.bodies.has(id));
  const entry = p.rollback.pages.find((x) => x.pageId === id);
  assert.throws(() => rollbackBody('<p>unrelated</p>', entry), (e) => e instanceof RollbackError && e.code === 'digest-mismatch');
});

test('rewrite: rollback manifest is plain JSON that survives serialization', () => {
  const p = plan([demoOperations.renameTitle, demoOperations.replaceUrlPrefix]);
  const manifest = JSON.parse(JSON.stringify(p.rollback));
  const original = bodiesOf(pages);
  const { bodies } = applyPlan(p, original);
  const applied = new Map(original); for (const [k, v] of bodies) applied.set(k, v);
  const restored = rollbackAll(manifest, applied);
  for (const [k, v] of restored) assert.equal(v, original.get(k));
  assert.match(manifest.planDigest, /^[0-9a-f]{64}$/);
});

test('rewrite: the portable SHA-256 used in browsers matches node:crypto byte for byte', () => {
  assert.equal(sha256Backend, 'node:crypto');
  const samples = ['', 'abc', 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(64), 'é€😀 mixed \u0000 text', ...pages.map((p) => p.body)];
  for (const s of samples) assert.equal(sha256Portable(s), createHash('sha256').update(s, 'utf8').digest('hex'));
  assert.equal(sha256Portable('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});
