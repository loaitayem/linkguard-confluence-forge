import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseYaml } from './helpers/mini-yaml.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const manifestText = read('manifest.yml');
const manifest = parseYaml(manifestText);
const marketplaceText = read('manifest.marketplace.yml.example');
const marketplaceManifest = parseYaml(marketplaceText);
const pkg = JSON.parse(read('package.json'));

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'node_modules') walk(full, out); } else out.push(full);
  }
  return out;
}
const files = walk(root);

function parseFrontmatter(mdText) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(mdText);
  assert.ok(m, 'SKILL.md must begin with YAML frontmatter');
  return parseYaml(m[1]);
}

const EXPECTED_SCOPES = [
  'read:content-details:confluence',
  'read:graph:page:confluence',
  'read:graph:space:confluence',
  'read:graph:team:atlassian',
  'read:graph:user:atlassian',
  'read:page:confluence',
  'read:space:confluence',
  'storage:app',
];

const EXPECTED_ACTIONS = [
  'audit-space-health',
  'find-stale-doc-owners',
  'inspect-page-context',
  'plan-safe-link-fix',
];

test('manifest: unlicensed Sharing profile omits app.licensing and scheduledTrigger filter, declares v1.1.0 modules on nodejs22.x', () => {
  assert.equal(manifest.app.runtime.name, 'nodejs22.x');
  assert.equal(manifest.app.licensing, undefined, 'app.licensing must be absent for Distribution: Sharing');
  assert.equal(manifest.modules.scheduledTrigger[0].filter, undefined, 'scheduledTrigger.filter.appIsLicensed must be absent');
  assert.match(manifest.app.id, /^ari:cloud:ecosystem::app\/[0-9a-f-]{36}$/);
  for (const m of [
    'confluence:spacePage', 'confluence:globalPage', 'confluence:contentBylineItem',
    'scheduledTrigger', 'rovo:agent', 'rovo:skill', 'rovo:mcp', 'action', 'function',
  ]) {
    assert.ok(Array.isArray(manifest.modules[m]) && manifest.modules[m].length >= 1, m);
  }
  assert.deepEqual(Object.keys(manifest.modules).sort(), [
    'action', 'confluence:contentBylineItem', 'confluence:globalPage', 'confluence:spacePage',
    'function', 'rovo:agent', 'rovo:mcp', 'rovo:skill', 'scheduledTrigger',
  ]);
});

test('manifest: manifest.marketplace.yml.example preserves licensed Marketplace profile with identical modules and scopes', () => {
  assert.equal(marketplaceManifest.app.runtime.name, 'nodejs22.x');
  assert.equal(marketplaceManifest.app.licensing.enabled, true);
  assert.equal(marketplaceManifest.modules.scheduledTrigger[0].filter.appIsLicensed, true);
  assert.deepEqual(Object.keys(marketplaceManifest.modules).sort(), Object.keys(manifest.modules).sort());
  assert.deepEqual([...marketplaceManifest.permissions.scopes].sort(), EXPECTED_SCOPES);
  assert.equal(marketplaceManifest.permissions.external, undefined);
  assert.equal(marketplaceManifest.remotes, undefined);
  assert.equal(marketplaceManifest.services, undefined);
});

test('manifest: satisfies Jan 5, 2027 app.rovo and rovo module schema limits', () => {
  const rovo = manifest.app.rovo;
  assert.ok(rovo && typeof rovo === 'object', 'app.rovo must be declared');
  assert.equal(typeof rovo.tag, 'string');
  assert.ok(rovo.tag.length >= 1 && rovo.tag.length <= 8, `app.rovo.tag length ${rovo.tag.length} <= 8`);
  assert.equal(typeof rovo.description, 'string');
  assert.ok(rovo.description.length >= 1 && rovo.description.length <= 100, `app.rovo.description length ${rovo.description.length} <= 100`);
  assert.ok(Array.isArray(rovo.keywords) && rovo.keywords.length >= 1, 'app.rovo.keywords non-empty');
  const keywordChars = rovo.keywords.join('').length;
  assert.ok(keywordChars <= 50, `app.rovo.keywords combined chars ${keywordChars} <= 50`);

  assert.equal(manifest.modules['rovo:agent'].length, 1);
  const agent = manifest.modules['rovo:agent'][0];
  assert.ok(agent.name.length <= 30, `rovo:agent name length ${agent.name.length} <= 30`);
  assert.ok(Array.isArray(agent.conversationStarters) && agent.conversationStarters.length === 4);
  for (const starter of agent.conversationStarters) {
    assert.ok(starter.length <= 85, `conversationStarter length ${starter.length} <= 85`);
  }
  assert.deepEqual([...agent.actions].sort(), EXPECTED_ACTIONS);

  assert.equal(manifest.modules['rovo:mcp'].length, 1, 'at most 1 rovo:mcp module');
  const mcp = manifest.modules['rovo:mcp'][0];
  assert.deepEqual(Object.keys(mcp).sort(), ['key', 'name', 'tools'], 'rovo:mcp allows only key, name, tools');
  assert.ok(mcp.name.length <= 30, `rovo:mcp name length ${mcp.name.length} <= 30`);
  assert.deepEqual([...mcp.tools].sort(), EXPECTED_ACTIONS);
});

test('manifest: rovo:skill SKILL.md frontmatter, folder name, allowed-tools and docs are valid', () => {
  assert.equal(manifest.modules['rovo:skill'].length, 1);
  const skill = manifest.modules['rovo:skill'][0];
  const dir = skill.source.dir;
  const folderName = path.basename(dir);
  const skillMdPath = path.join(dir, 'SKILL.md');
  assert.ok(fs.existsSync(path.join(root, skillMdPath)), `${skillMdPath} exists`);
  const skillText = read(skillMdPath);
  const lineCount = skillText.split('\n').length;
  assert.ok(lineCount < 180, `SKILL.md has ${lineCount} lines (< 180)`);
  const fm = parseFrontmatter(skillText);
  assert.equal(fm.name, folderName, 'SKILL.md name must match folder name');
  assert.equal(fm.name, skill.key, 'SKILL.md name must match rovo:skill key');
  assert.ok(fm.name.length <= 55, `SKILL.md name length ${fm.name.length} <= 55`);
  assert.equal(fm.license, 'MIT');
  assert.ok(typeof fm.description === 'string' && fm.description.length >= 40);
  const allowedTools = String(fm['allowed-tools'] || '').trim().split(/\s+/).filter(Boolean).sort();
  assert.deepEqual(allowedTools, [...skill.dependencies.tools].sort());
  assert.deepEqual(allowedTools, EXPECTED_ACTIONS);

  const rubric = read(path.join(dir, 'references', 'readiness-rubric.md'));
  assert.match(rubric, /brokenLinks/);
  assert.match(rubric, /Blast Radius/i);
  const mcpDoc = read('docs/mcp-client-skill.md');
  assert.match(mcpDoc, /https:\/\/mcp\.atlassian\.com\/forge\/<appId>/);
  assert.match(mcpDoc, /MIT/);
});

test('manifest: zero egress, zero external.fetch, zero remotes, zero services containers, zero @forge/llm', () => {
  const uncommented = manifestText.replace(/#.*$/gm, '');
  assert.ok(!/external\s*:/.test(uncommented), 'no external block');
  assert.ok(!/fetch\s*:/.test(uncommented), 'no fetch block');
  assert.ok(!/^\s*remotes\s*:/m.test(uncommented), 'no remotes');
  assert.ok(!/^\s*services\s*:/m.test(uncommented), 'no Forge Containers services block');
  assert.ok(!/egress|backend\s*:|client\s*:|images\s*:|fonts\s*:|styles\s*:|scripts\s*:/.test(uncommented), 'no egress permission keys');
  assert.equal(manifest.permissions.external, undefined);
  assert.equal(manifest.remotes, undefined);
  assert.equal(manifest.services, undefined);
  for (const f of files) {
    if (f.includes(`${path.sep}test${path.sep}`) || f.endsWith('README.md')) continue;
    const text = fs.readFileSync(f, 'utf8');
    assert.ok(!/@forge\/llm/.test(text), `${path.relative(root, f)} must not reference @forge/llm`);
  }
});

test('manifest: scopes are read-only Confluence + Teamwork Graph plus storage:app, exactly the eight required', () => {
  assert.deepEqual([...manifest.permissions.scopes].sort(), EXPECTED_SCOPES);
  assert.ok(manifest.permissions.scopes.every((s) => s.startsWith('read:') || s === 'storage:app'));
  assert.ok(!manifest.permissions.scopes.some((s) => /write|delete|manage|admin/.test(s)));
});

test('manifest: every module, action and skill reference resolves to a defined function, resource and exported handler', () => {
  const fnKeys = new Set(manifest.modules.function.map((f) => f.key));
  const resKeys = new Set(manifest.resources.map((r) => r.key));
  const actionKeys = new Set(manifest.modules.action.map((a) => a.key));
  const skillKeys = new Set(manifest.modules['rovo:skill'].map((s) => s.key));
  const ui = [...manifest.modules['confluence:spacePage'], ...manifest.modules['confluence:globalPage'], ...manifest.modules['confluence:contentBylineItem']];
  for (const m of ui) {
    assert.ok(resKeys.has(m.resource), `${m.key} resource`);
    assert.ok(fnKeys.has(m.resolver.function), `${m.key} resolver`);
    assert.equal(m.render, 'native', `${m.key} uses UI Kit 2`);
    assert.ok(m.title && m.key);
  }
  for (const t of manifest.modules.scheduledTrigger) { assert.ok(fnKeys.has(t.function)); assert.ok(['hour', 'day', 'week'].includes(t.interval)); }
  for (const a of manifest.modules.action) {
    assert.equal(a.actionVerb, 'GET', `${a.key} must have actionVerb GET`);
    assert.ok(fnKeys.has(a.function), `${a.key} function exists`);
    assert.ok(a.inputs && typeof a.inputs === 'object', `${a.key} declares typed inputs`);
  }
  for (const ag of manifest.modules['rovo:agent']) {
    for (const sk of ag.skills) assert.ok(skillKeys.has(sk), `agent skill ${sk}`);
    for (const ak of ag.actions) assert.ok(actionKeys.has(ak), `agent action ${ak}`);
  }
  for (const sk of manifest.modules['rovo:skill']) {
    for (const tk of sk.dependencies.tools) assert.ok(actionKeys.has(tk), `skill tool ${tk}`);
  }
  for (const mcp of manifest.modules['rovo:mcp']) {
    for (const tk of mcp.tools) assert.ok(actionKeys.has(tk), `mcp tool ${tk}`);
  }
  const keys = [
    ...ui, ...manifest.modules.function, ...manifest.modules.scheduledTrigger,
    ...manifest.modules['rovo:agent'], ...manifest.modules['rovo:skill'],
    ...manifest.modules['rovo:mcp'], ...manifest.modules.action,
  ].map((m) => m.key);
  assert.equal(new Set(keys).size, keys.length, 'module keys are unique');
  for (const k of keys) assert.match(k, /^[a-zA-Z0-9_-]{1,255}$/);
  for (const f of manifest.modules.function) {
    const [file, exp] = f.handler.split('.');
    assert.ok(fs.existsSync(path.join(root, 'src', `${file}.js`)), `src/${file}.js exists`);
    assert.match(read(`src/${file}.js`), new RegExp(`export (const|function|async function) ${exp}\\b`), `${f.handler} is exported`);
  }
  for (const r of manifest.resources) assert.ok(fs.existsSync(path.join(root, r.path)), r.path);
});

test('package: Forge packages and react are declared with bounded ranges for production deployment', () => {
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), ['@forge/api', '@forge/bridge', '@forge/react', '@forge/resolver', 'react']);
  for (const [dep, range] of Object.entries(pkg.dependencies)) {
    assert.ok(range.startsWith('^'), `${dep} uses bounded caret range (${range})`);
  }
  assert.match(pkg.scripts.deploy, /-e\s+production/);
  assert.equal(pkg.devDependencies, undefined);
  assert.equal(pkg.license, 'MIT');
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.version, '1.1.0');
});

test('engine: modules import only each other and node: built-ins (zero npm dependencies)', () => {
  const engineFiles = files.filter((f) => f.includes(`${path.sep}src${path.sep}engine${path.sep}`));
  assert.equal(engineFiles.length, 5);
  for (const f of engineFiles) {
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)) {
      assert.ok(m[1].startsWith('./') || m[1].startsWith('node:'), `${path.basename(f)} imports ${m[1]}`);
    }
    assert.ok(!/\brequire\(/.test(src));
  }
});

test('source: no network primitives or @forge/llm anywhere in shipped code', () => {
  const shipped = files.filter((f) => /[\\/]src[\\/]/.test(f));
  assert.ok(shipped.length >= 8);
  for (const f of shipped) {
    const src = fs.readFileSync(f, 'utf8').replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.ok(!/\bfetch\s*\(/.test(src), `${path.basename(f)} fetch`);
    assert.ok(!/XMLHttpRequest|WebSocket|node:http|node:https|node:net|node:dgram|node:child_process|requestRemote|\.fetch\(|@forge\/llm/.test(src), `${path.basename(f)} network/llm`);
  }
});

test('hygiene: no internal strings, secrets or tokens anywhere in the folder', () => {
  const banned = new RegExp(['fab' + 'roq', 'col' + 'ony', 'tow' + 'er', 'ant ' + 'worker', 'lo' + 'ai', 'ASK' + '-2026', 'rev' + 'b-', 'api[_-]?key\\s*[:=]\\s*\\S{8,}', 'BEGIN (RSA |EC )?PRIVATE KEY', 'ATATT[0-9A-Za-z_-]{20,}'].join('|'), 'i');
  for (const f of files) {
    // Owner's order of December 17: the company logo on every product. Exactly one logo line at the foot of a page is allowed; the name stays banned everywhere else.
    const mark = new RegExp('<p class="' + 'fab' + 'roq-mark">[\\s\\S]*?<\\/p>', 'g'), raw = fs.readFileSync(f, 'utf8'), marks = raw.match(mark) || [];
    assert.ok(marks.length <= 1, `${path.relative(root, f)} has more than one logo line`);
    const text = raw.replace(mark, '');
    assert.ok(!banned.test(text), `${path.relative(root, f)} contains an internal string`);
  }
});

test('hygiene: folder stays under 500 KB, with no node_modules and no lockfile', () => {
  assert.ok(!fs.existsSync(path.join(root, 'node_modules')));
  assert.ok(!fs.existsSync(path.join(root, 'package-lock.json')));
  const bytes = files.reduce((n, f) => n + fs.statSync(f).size, 0);
  assert.ok(bytes < 500 * 1024, `folder is ${bytes} bytes (must be < 500 KB)`);
});

test('docs: README, marketplace listing and MIT license are present and consistent with the manifest', () => {
  assert.match(read('LICENSE'), /^MIT License/);
  const readme = read('README.md');
  for (const cmd of ['forge login', 'forge site provision', 'forge register', 'forge deploy', 'forge install', 'node --test']) {
    assert.ok(readme.includes(cmd), cmd);
  }
  const listing = read('MARKETPLACE-LISTING.md');
  assert.match(listing, /Free/); assert.match(listing, /\$1\.50/); assert.match(listing, /Runs on Atlassian/);
  for (const scope of manifest.permissions.scopes) assert.ok(readme.includes(scope) || listing.includes(scope), `${scope} is documented`);
});
