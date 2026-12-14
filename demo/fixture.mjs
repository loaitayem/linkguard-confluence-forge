// Fictional "Acme Corp" Confluence site used by the offline demo and the tests.
// Three spaces, 30 pages of realistic storage-format content with deliberate
// documentation defects: broken links and anchors, orphans, stale runbooks,
// duplicate and case-colliding titles, a redirect cycle, unsafe links.

export const AS_OF = '2026-12-14T00:00:00Z';
export const SITE_HOSTS = ['acme.atlassian.net'];

const esc = (s) => s.split('&').join('&amp;').split('<').join('&lt;').split('>').join('&gt;').split('"').join('&quot;');

/** ac:link to a page. */
const link = (title, { space, anchor, text } = {}) =>
  `<ac:link${anchor ? ` ac:anchor="${esc(anchor)}"` : ''}><ri:page ri:content-title="${esc(title)}"${space ? ` ri:space-key="${space}"` : ''} />` +
  `${text ? `<ac:plain-text-link-body><![CDATA[${text}]]></ac:plain-text-link-body>` : ''}</ac:link>`;
const anchorMacro = (name) => `<ac:structured-macro ac:name="anchor"><ac:parameter ac:name="">${name}</ac:parameter></ac:structured-macro>`;
const a = (href, text) => `<a href="${esc(href)}">${text}</a>`;
const p = (...parts) => `<p>${parts.join(' ')}</p>`;
const h = (level, text) => `<h${level}>${esc(text)}</h${level}>`;
const code = (text) => `<ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA[${text}]]></ac:plain-text-body></ac:structured-macro>`;

export const spaces = [
  { key: 'ENG', name: 'Engineering', homepageId: '1001' },
  { key: 'HR', name: 'People Operations', homepageId: '2001' },
  { key: 'SUP', name: 'Customer Support', homepageId: '3001' },
];

export const pages = [
  // ----------------------------------------------------------------- ENG
  {
    id: '1001', spaceKey: 'ENG', title: 'Engineering Home', lastModified: '2026-12-01T09:00:00Z',
    body: h(1, 'Engineering') + p('Start here:', link('Architecture Overview'), ',', link('Deploy Runbook'), ',', link('Incident Response Runbook'), ',', link('Onboarding Guide'), ',', link('Release Notes'), ',', link('API Style Guide'), ',', link('Q&A & R&D Notes'), '.')
      + p('Setting up staging? See', link('Staging Setup'), '. New hires also take', link('Security Training', { space: 'HR' }), '.'),
  },
  {
    id: '1002', spaceKey: 'ENG', title: 'Deploy Runbook', labels: ['runbook'], lastModified: '2025-03-01T10:00:00Z',
    body: h(1, 'Deploy Runbook') + anchorMacro('Pre-flight') + h(2, 'Pre-flight checks')
      + p('Run the checks, then follow', link('Rollback Procedure', { anchor: 'Verify-Health', text: 'the rollback health check' }), 'if anything fails.')
      + p('Provision the target first:', link('Staging Setup'), '.')
      + p('Jump back to the', a('#Pre-flight', 'pre-flight list'), 'or the', a('#Smoke-Tests', 'smoke tests'), '.')
      + p(a('https://status.acme-corp.example/deploys', 'Deploy status board'), '|', a('/wiki/spaces/ENG/pages/1006/Data+Pipeline#Stages', 'pipeline stages')),
  },
  {
    id: '1003', spaceKey: 'ENG', title: 'Rollback Procedure', lastModified: '2026-10-20T14:30:00Z',
    body: h(1, 'Rollback Procedure') + p('Roll back with the previous artifact.') + h(2, 'Verify Health')
      + p('After a rollback follow', link('Deploy Runbook'), 'and read', link('Incident Response Runbook', { anchor: 'Escalation-Matrix' }), '.')
      + code('# an example only, this is not a link: <ri:page ri:content-title="Does Not Exist" />\nkubectl rollout undo deploy/app'),
  },
  {
    id: '1004', spaceKey: 'ENG', title: 'Incident Response Runbook', labels: ['runbook', 'security'], lastModified: '2025-04-10T08:00:00Z',
    body: h(1, 'Incident Response Runbook') + h(2, 'Severity Levels') + h(2, 'Escalation Contacts')
      + p('Page the on-call engineer: ', a('mailto:oncall@acme-corp.example', 'oncall@acme-corp.example'), '.')
      + p('Customer-facing steps live in', link('Escalation Policy', { space: 'SUP' }), 'and rollback steps in', link('Rollback Procedure'), '.')
      + p(a('javascript:alert(document.cookie)', 'One-click status update')),
  },
  {
    id: '1005', spaceKey: 'ENG', title: 'Architecture Overview', lastModified: '2026-11-02T11:00:00Z',
    body: h(1, 'Architecture Overview') + p('Billing is described in', link('Old Billing Service'), '.')
      + p('Data flows through', a('/wiki/spaces/ENG/pages/1006/Data+Pipeline#Stages', 'the data pipeline'), '. Retired design:', a('/wiki/spaces/ENG/pages/9999/Retired-Design', 'Retired Design'), '.'),
  },
  {
    id: '1006', spaceKey: 'ENG', title: 'Data Pipeline', lastModified: '2026-09-30T16:20:00Z',
    body: h(1, 'Data Pipeline') + h(2, 'Stages') + p('Batch jobs feed the warehouse. Overview:', link('Architecture Overview'), '. Deploys:', link('Deploy Runbook'), '.')
      + p(a('https://docs.acme-corp.example/pipelines', 'Vendor docs')),
  },
  {
    id: '1007', spaceKey: 'ENG', title: 'Onboarding Guide', lastModified: '2026-08-15T09:00:00Z',
    body: h(1, 'Engineering Onboarding') + p('Next:', link('Dev Environment Setup'), '. Questions? Back to', link('Engineering Home'), '.'),
  },
  {
    id: '1008', spaceKey: 'ENG', title: 'Dev Environment Setup', lastModified: '2024-11-05T12:00:00Z',
    body: h(1, 'Dev Environment Setup') + p('Install the toolchain, then return to the', link('Onboarding Guide'), '.'),
  },
  {
    id: '1009', spaceKey: 'ENG', title: 'Release Notes', lastModified: '2026-11-28T17:00:00Z',
    body: h(1, 'Release Notes') + p('v4.12 shipped with the new', link('Deploy Runbook'), '.'),
  },
  {
    id: '1010', spaceKey: 'ENG', title: 'API Style Guide', lastModified: '2026-08-01T09:00:00Z',
    body: h(1, 'API Style Guide') + p('Return to', link('Engineering Home'), '.'),
  },
  { id: '1011', spaceKey: 'ENG', title: 'Api Style Guide', lastModified: '2024-06-01T09:00:00Z', body: h(1, 'Api Style Guide (old copy)') + p('Superseded.') },
  {
    id: '1012', spaceKey: 'ENG', title: 'Legacy Build Server Notes', lastModified: '2023-02-14T09:00:00Z',
    body: h(1, 'Legacy Build Server Notes') + p('Decommissioned. See', link('Deploy Runbook'), '.'),
  },
  {
    id: '1013', spaceKey: 'ENG', title: 'Q&A & R&D Notes', lastModified: '2026-07-07T09:00:00Z',
    body: h(1, 'Q&A & R&D Notes') + p('Open questions are tracked on', link('Engineering Home'), '.'),
  },
  {
    id: '1014', spaceKey: 'ENG', title: 'Old Billing Service', lastModified: '2026-08-01T09:00:00Z',
    redirectTo: { title: 'Billing Service (v2)' }, body: p('This page moved.'),
  },
  {
    id: '1015', spaceKey: 'ENG', title: 'Billing Service (v2)', lastModified: '2026-08-01T09:00:00Z',
    redirectTo: { title: 'Old Billing Service' }, body: p('This page moved.'),
  },
  {
    id: '1016', spaceKey: 'ENG', title: 'Staging Environment Setup', lastModified: '2026-09-05T09:00:00Z',
    body: h(1, 'Staging Environment Setup') + p('Created from', link('Deploy Runbook'), '.'),
  },
  // ------------------------------------------------------------------ HR
  {
    id: '2001', spaceKey: 'HR', title: 'People Home', lastModified: '2026-11-15T09:00:00Z',
    body: h(1, 'People Operations') + p(link('Security Training'), ',', link('Onboarding Guide'), ',', link('Leave Policy'), '.')
      + p('Legal escalations:', link('Legal Hold Process', { space: 'LEGAL' }), '.'),
  },
  {
    id: '2002', spaceKey: 'HR', title: 'Security Training', labels: ['security'], lastModified: '2025-02-20T09:00:00Z',
    body: h(1, 'Security Training') + p('Complete yearly. Back to', link('People Home'), '.'),
  },
  {
    id: '2003', spaceKey: 'HR', title: 'Onboarding Guide', lastModified: '2026-10-10T09:00:00Z',
    body: h(1, 'People Onboarding') + p('Read', link('Leave Policy'), 'and return to', link('People Home'), '.')
      + p(a('https://wiki.acme-corp.example/hr/benefits', 'Benefits portal'), '|', a('https://wiki.acme-corp.example.partner.test/offers', 'Partner offers')),
  },
  {
    id: '2004', spaceKey: 'HR', title: 'Leave Policy', labels: ['policy'], lastModified: '2025-01-10T09:00:00Z',
    body: h(1, 'Leave Policy') + p('See', a('/wiki/spaces/HR/pages/2002/Security+Training', 'training'), 'and', link('People Home'), '.'),
  },
  {
    id: '2005', spaceKey: 'HR', title: 'Benefits FAQ', lastModified: '2026-09-03T09:00:00Z',
    body: h(1, 'Benefits FAQ') + p('Leave rules:', link('Leave Policy'), '. Portal:', a('https://wiki.acme-corp.example/hr/benefits/faq', 'FAQ portal'), '.'),
  },
  { id: '2006', spaceKey: 'HR', title: 'Holiday Calendar 2024', lastModified: '2024-01-02T09:00:00Z', body: h(1, 'Holiday Calendar 2024') + p('Archived.') },
  // ----------------------------------------------------------------- SUP
  {
    id: '3001', spaceKey: 'SUP', title: 'Support Home', lastModified: '2026-12-02T09:00:00Z',
    body: h(1, 'Customer Support') + p(link('Escalation Policy'), ',', link('Release Notes'), ',', link('Macros Library'), ',', link('Customer Tiers'), ',', link('Triage Guide'), ',', link('Attachments Index'), '.'),
  },
  {
    id: '3002', spaceKey: 'SUP', title: 'Escalation Policy', lastModified: '2026-10-30T09:00:00Z',
    body: h(1, 'Escalation Policy') + p('Triage first:', link('Triage Guide'), '. Engineering contacts:', link('Incident Response Runbook', { space: 'ENG', anchor: 'Escalation-Contacts' }), '.'),
  },
  {
    id: '3003', spaceKey: 'SUP', title: 'Release Notes', lastModified: '2026-11-20T09:00:00Z',
    body: h(1, 'Customer Release Notes') + p('Back to', link('Support Home'), '.'),
  },
  {
    id: '3004', spaceKey: 'SUP', title: 'Macros Library', lastModified: '2025-06-15T09:00:00Z',
    body: h(1, 'Macros Library') + p('Follow the', link('Triage Guide', { anchor: 'Priority-Matrix' }), 'before replying.'),
  },
  {
    id: '3005', spaceKey: 'SUP', title: 'Customer Tiers', lastModified: '2026-10-11T09:00:00Z',
    body: h(1, 'Customer Tiers') + p('Back to', link('Support Home'), '.')
      + p(a('data:text/html,<script>alert(1)</script>', 'Tier calculator'), '|', '<a href="  Java&#x73;cript:void(0)">Quick action</a>'),
  },
  {
    id: '3006', spaceKey: 'SUP', title: 'Triage Guide', lastModified: '2026-09-09T09:00:00Z',
    body: h(1, 'Triage Guide') + anchorMacro('triage-start') + h(2, 'Triage Steps')
      + p('Escalate with the', link('Escalation Policy'), '. Home:', link('Support Home'), '. Jump to', a('#Triage-Steps', 'the steps'), '.')
      + `<p>Multi-line markup is common in exports: <ac:link ac:anchor='triage-start'><ri:page
          ri:content-title="Triage Guide"
          ri:space-key='SUP' /></ac:link></p>`,
  },
  { id: '3007', spaceKey: 'SUP', title: 'Legacy Ticket Process', lastModified: '2023-09-09T09:00:00Z', body: h(1, 'Legacy Ticket Process') + p('Replaced in 2024.') },
  {
    id: '3008', spaceKey: 'SUP', title: 'Attachments Index', lastModified: '2026-10-04T09:00:00Z',
    body: h(1, 'Attachments Index') + p('SLA sheet:', '<ac:link><ri:attachment ri:filename="sla.pdf"><ri:page ri:content-title="Customer Tiers" /></ri:attachment></ac:link>', '. Brand kit:', '<ac:link><ri:attachment ri:filename="brand.zip" /></ac:link>', '.')
      + p('Back to', link('Support Home'), '.'),
  },
];

export const demoOperations = {
  renameTitle: { op: 'renameTitle', spaceKey: 'ENG', from: 'Rollback Procedure', to: 'Rollback and Recovery' },
  repairTitle: { op: 'renameTitle', spaceKey: 'ENG', from: 'Staging Setup', to: 'Staging Environment Setup' },
  moveSpace: { op: 'moveSpace', fromSpace: 'SUP', toSpace: 'ENG', titles: ['Triage Guide', 'Release Notes'] },
  replaceUrlPrefix: { op: 'replaceUrlPrefix', from: 'https://wiki.acme-corp.example', to: 'https://docs.acme-corp.example' },
};

export const DEMO_CLOUD_ID = '11111111-2222-3333-4444-555555555555';

/** Deterministic synthetic Teamwork Graph context for the offline demo and tests. */
export const teamworkGraphByPageId = {
  '1002': {
    twgStatus: 'ok',
    owners: [{ accountId: 'acc-sre-1', displayName: 'Maya Lin' }],
    contributors: [{ accountId: 'acc-sre-1', displayName: 'Maya Lin' }, { accountId: 'acc-eng-2', displayName: 'Devon Patel' }],
    creator: { accountId: 'acc-sre-1', displayName: 'Maya Lin' },
    linkedPages: [
      { id: '1001', title: 'Engineering Home', spaceKey: 'ENG' },
      { id: '1003', title: 'Rollback Procedure', spaceKey: 'ENG' },
      { id: '1006', title: 'Data Pipeline', spaceKey: 'ENG' },
      { id: '1009', title: 'Release Notes', spaceKey: 'ENG' },
    ],
    teams: [{ id: 'team-sre', displayName: 'Platform Reliability' }],
  },
  '1004': {
    twgStatus: 'ok',
    owners: [],
    contributors: [{ accountId: 'acc-sec-1', displayName: 'Samira Haddad' }],
    creator: { accountId: 'acc-sec-1', displayName: 'Samira Haddad' },
    linkedPages: [
      { id: '1001', title: 'Engineering Home', spaceKey: 'ENG' },
      { id: '1003', title: 'Rollback Procedure', spaceKey: 'ENG' },
      { id: '3002', title: 'Escalation Policy', spaceKey: 'SUP' },
    ],
    teams: [{ id: 'team-sec', displayName: 'Security Incident Response' }],
  },
  '1005': {
    twgStatus: 'ok',
    owners: [{ accountId: 'acc-arch-1', displayName: 'Jordan Reyes' }],
    contributors: [{ accountId: 'acc-arch-1', displayName: 'Jordan Reyes' }],
    creator: { accountId: 'acc-arch-1', displayName: 'Jordan Reyes' },
    linkedPages: [
      { id: '1001', title: 'Engineering Home', spaceKey: 'ENG' },
      { id: '1006', title: 'Data Pipeline', spaceKey: 'ENG' },
    ],
    teams: [{ id: 'team-arch', displayName: 'Core Architecture' }],
  },
  '2002': {
    twgStatus: 'ok',
    owners: [{ accountId: 'acc-hr-1', displayName: 'Priya Nair' }],
    contributors: [{ accountId: 'acc-hr-1', displayName: 'Priya Nair' }],
    creator: { accountId: 'acc-hr-1', displayName: 'Priya Nair' },
    linkedPages: [{ id: '1001', title: 'Engineering Home', spaceKey: 'ENG' }, { id: '2004', title: 'Leave Policy', spaceKey: 'HR' }],
    teams: [{ id: 'team-people', displayName: 'People Operations' }],
  },
  '3005': {
    twgStatus: 'empty-or-scope-ungranted',
    owners: [],
    contributors: [],
    creator: null,
    linkedPages: [],
    teams: [],
  },
};

export const demoRovoStarters = [
  'Audit this Confluence space for broken links and AI readiness',
  'Which stale or broken pages here have the highest blast radius and who owns them',
  'Inspect the current page for link defects and Teamwork Graph owners',
  'Plan a dry-run link rewrite to fix a renamed page title in this space',
];
