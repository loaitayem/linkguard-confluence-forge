// LinkGuard & Stale-Doc Audit: Forge UI Kit 2 frontend.
// One resource serves the space page, the site-wide page and the page byline popup.

import React, { useEffect, useMemo, useState } from 'react';
import ForgeReconciler, {
  Box, Stack, Inline, Heading, Text, Button, ButtonGroup, Lozenge, DynamicTable,
  Select, Textfield, TextArea, Label, CodeBlock, LineChart, SectionMessage, Spinner, Tabs, TabList, Tab, TabPanel, useProductContext, xcss,
} from '@forge/react';
import * as forgeBridge from '@forge/bridge';
import {
  FINDING_TYPES, SEVERITIES, REWRITE_OPERATIONS, ROVO_AGENT_NAME, ROVO_AGENT_KEY, ROVO_AGENT_STARTERS,
  emptyFilters, kpiCards, visibleFindings, severityAppearance, buildOperation, planHeadline, previewText,
  scoreBand, freshnessText, inlineArtifactParts, assembleArtifact, licenseLabel, mcpEndpointFor,
  rovoPromptForPage, summarizeTwgContext, rankTopRiskPages,
} from './view-model.mjs';

const invoke = (...args) => forgeBridge.invoke(...args);

const openRovoSteward = async (prompt) => {
  const rovoApi = forgeBridge.rovo;
  if (!rovoApi || typeof rovoApi.open !== 'function') {
    return { opened: false, message: 'Rovo chat launch is unavailable on this site. Open Rovo Chat and select LinkGuard Steward.' };
  }
  await rovoApi.open({ type: 'forge', agentKey: ROVO_AGENT_KEY, agentName: ROVO_AGENT_NAME, prompt });
  return { opened: true, message: '' };
};

const call = async (name, payload) => {
  const res = await invoke(name, payload);
  if (!res || res.ok === false) {
    throw Object.assign(new Error(res?.error?.message || 'The request failed'), { code: res?.error?.code });
  }
  return res;
};

const cardStyles = xcss({ borderStyle: 'solid', borderWidth: 'border.width', borderColor: 'color.border', borderRadius: 'border.radius' });

const KpiCards = ({ summary }) => (
  <Inline space="space.200" shouldWrap>
    {kpiCards(summary).map((k) => (
      <Box key={k.id} padding="space.200" xcss={cardStyles}>
        <Stack space="space.050">
          <Text>{k.label}</Text>
          <Heading as="h2">{`${k.value}${k.suffix ? ` ${k.suffix}` : ''}`}</Heading>
          <Lozenge appearance={k.appearance}>{k.hint || (k.value ? 'Review' : 'Clean')}</Lozenge>
        </Stack>
      </Box>
    ))}
  </Inline>
);

const ScoreBreakdown = ({ summary }) => {
  const rows = summary.readiness.components.map((c) => ({
    key: c.key,
    cells: [
      { key: 'l', content: c.label },
      { key: 'w', content: String(c.weight) },
      { key: 'r', content: `${(c.rate * 100).toFixed(1)}%` },
      { key: 'p', content: String(c.points) },
    ],
  }));
  return (
    <DynamicTable
      caption="How the readiness score is calculated"
      head={{ cells: ['Component', 'Weight', 'Affected', 'Points'].map((c) => ({ key: c, content: c })) }}
      rows={rows}
    />
  );
};

const FindingsTable = ({ findings, filters, setFilters, spaces }) => {
  const rows = useMemo(() => visibleFindings(findings, filters).slice(0, 500).map((f) => ({
    key: f.id,
    cells: [
      { key: 's', content: <Lozenge appearance={severityAppearance(f.severity)}>{f.severity}</Lozenge> },
      { key: 't', content: f.type },
      { key: 'sp', content: f.spaceKey },
      { key: 'p', content: f.pageTitle },
      { key: 'm', content: f.message },
    ],
  })), [findings, filters]);
  const spaceOptions = [{ label: 'All spaces', value: 'all' }, ...spaces.map((s) => ({ label: `${s.name} (${s.key})`, value: s.key }))];
  return (
    <Stack space="space.200">
      <Inline space="space.200" shouldWrap>
        <Select appearance="default" placeholder="All types" options={FINDING_TYPES} onChange={(o) => setFilters({ ...filters, type: o.value })} />
        <Select appearance="default" placeholder="Any severity" options={SEVERITIES} onChange={(o) => setFilters({ ...filters, severity: o.value })} />
        <Select appearance="default" placeholder="All spaces" options={spaceOptions} onChange={(o) => setFilters({ ...filters, spaceKey: o.value })} />
        <Textfield placeholder="Search pages and messages" onChange={(e) => setFilters({ ...filters, query: e.target.value })} />
      </Inline>
      <DynamicTable
        caption={`${rows.length} finding(s) shown`}
        head={{ cells: ['Severity', 'Type', 'Space', 'Page', 'Detail'].map((c) => ({ key: c, content: c })) }}
        rows={rows}
        rowsPerPage={15}
        emptyView="No findings match these filters."
      />
    </Stack>
  );
};

const Artifact = ({ file, loadPage }) => {
  const inline = useMemo(() => typeof file.content === 'string' ? inlineArtifactParts(file.content) : [], [file]);
  const pageCount = file.pageCount ?? inline.length;
  const [state, setState] = useState({ index: 0, content: '', busy: false, error: '' });
  const [copy, setCopy] = useState({ busy: false, content: null, status: '' });
  const [encoded, setEncoded] = useState(false);
  const fetchPage = async (index) => {
    if (!file.artifactId) return inline[index];
    const page = await loadPage({ artifactId: file.artifactId, index });
    if (page.index !== index || page.artifactId !== file.artifactId || page.pageCount !== pageCount || page.encoding !== 'base64') {
      throw new Error('File changed. Generate it again.');
    }
    return page.content;
  };
  useEffect(() => {
    let current = true;
    setState((previous) => ({ ...previous, busy: true, content: '', error: '' }));
    fetchPage(state.index).then(
      (content) => { if (current) setState((previous) => ({ ...previous, busy: false, content })); },
      (error) => { if (current) setState((previous) => ({ ...previous, busy: false, error: error.message })); },
    );
    return () => { current = false; };
  }, [file, state.index]);
  const prepareCopy = async () => {
    setCopy({ busy: true, content: null, status: '' });
    try {
      const content = file.artifactId ? await assembleArtifact(file, fetchPage) : file.content;
      setCopy({ busy: false, content, status: 'File ready to copy.' });
    } catch (error) { setCopy({ busy: false, content: null, status: error.message }); }
  };
  const copyFile = async () => {
    try {
      await globalThis.navigator.clipboard.writeText(copy.content);
      setCopy({ busy: false, content: null, status: 'Copied. Save the clipboard contents using the filename above.' });
    } catch {
      setCopy({ busy: false, content: null, status: 'Clipboard access is unavailable. Use the numbered Base64 pages below.' });
    }
  };
  const singleText = pageCount === 1 && !encoded && typeof file.content === 'string';
  const move = (offset) => setState((previous) => ({ index: previous.index + offset, busy: true, content: '', error: '' }));
  return (
    <Stack space="space.100">
      <Text><Text as="span" weight="bold">{file.filename}</Text>{` • ${file.bytes} bytes`}</Text>
      {file.partial && <SectionMessage appearance="warning" title="Partial export"><Text>{file.partialReason}</Text></SectionMessage>}
      {globalThis.navigator?.clipboard?.writeText && (
        <Button onClick={copy.content === null ? prepareCopy : copyFile} isDisabled={copy.busy}>
          {copy.content === null ? 'Prepare complete file for clipboard' : 'Copy complete file'}
        </Button>
      )}
      {copy.status && <Text>{copy.status}</Text>}
      {pageCount === 1 && <Button onClick={() => setEncoded(!encoded)}>{encoded ? 'Show file text' : 'Show exact bytes as Base64'}</Button>}
      <Text>{singleText ? 'Copy the full text below, or use Base64 to preserve exact bytes.'
        : 'Copy one Base64 value per line into parts.txt, in page order. Decode each line separately and join the decoded bytes.'}</Text>
      {!singleText && <CodeBlock language="text" text={'python3 -c "import base64,sys; [sys.stdout.buffer.write(base64.b64decode(line.strip(), validate=True)) for line in sys.stdin if line.strip()]" < parts.txt > ' + file.filename} />}
      {pageCount > 1 && <ButtonGroup>
        <Button isDisabled={state.busy || state.index === 0} onClick={() => move(-1)}>Previous page</Button>
        <Button isDisabled={state.busy || state.index + 1 === pageCount} onClick={() => move(1)}>Next page</Button>
      </ButtonGroup>}
      <Text>{`Page ${state.index + 1} of ${pageCount}`}</Text>
      {state.busy && <Spinner />}
      {state.error && <SectionMessage appearance="error" title="Could not retrieve file page"><Text>{state.error}</Text></SectionMessage>}
      {!state.busy && !state.error && <>
        <Label labelFor={file.filename}>{singleText ? 'Complete file text' : 'Base64 file page'}</Label>
        <TextArea id={file.filename} resize="none" isReadOnly isMonospaced value={singleText ? file.content : state.content} />
      </>}
    </Stack>
  );
};

const RewritePanel = ({ spaceKey, scopeKeys }) => {
  const [kind, setKind] = useState('renameTitle');
  const [form, setForm] = useState({ spaceKey: spaceKey || '' });
  const [state, setState] = useState({ busy: false, error: '', plan: null });
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });
  const run = async () => {
    const built = buildOperation(kind, form);
    if (built.error) { setState({ busy: false, error: built.error, plan: null }); return; }
    setState({ busy: true, error: '', plan: null });
    try {
      const keys = built.spaceKeys.length ? built.spaceKeys : scopeKeys;
      const res = await call('planBulkRewrite', { scope: { spaceKeys: keys }, operations: [built.op] });
      setState({ busy: false, error: '', plan: res.plan, rollback: res.rollback });
    } catch (err) { setState({ busy: false, error: err.message, plan: null }); }
  };
  const plan = state.plan;
  const rollback = useMemo(() => {
    if (state.rollback) return state.rollback;
    if (!plan?.rollback) return null;
    const content = JSON.stringify(plan.rollback, null, 2);
    return { filename: 'linkguard-rollback.json', content, bytes: new TextEncoder().encode(content).length };
  }, [state.rollback, plan]);
  return (
    <Stack space="space.200">
      <SectionMessage appearance="information" title="Dry run only">
        <Text>LinkGuard never edits a page. Review the proposed changes and save the rollback manifest.</Text>
      </SectionMessage>
      <Select options={REWRITE_OPERATIONS} placeholder="Choose an operation" onChange={(o) => setKind(o.value)} />
      {kind === 'renameTitle' && (<Stack space="space.100">
        <Textfield placeholder="Space key" value={form.spaceKey} onChange={set('spaceKey')} />
        <Textfield placeholder="Current title" onChange={set('from')} />
        <Textfield placeholder="New title" onChange={set('to')} />
      </Stack>)}
      {kind === 'moveSpace' && (<Stack space="space.100">
        <Textfield placeholder="From space key" onChange={set('fromSpace')} />
        <Textfield placeholder="To space key" onChange={set('toSpace')} />
        <Textfield placeholder="Titles to move, separated by new lines (blank = whole space)" onChange={set('titles')} />
      </Stack>)}
      {kind === 'replaceUrlPrefix' && (<Stack space="space.100">
        <Textfield placeholder="Space key to scan" value={form.spaceKey} onChange={set('spaceKey')} />
        <Textfield placeholder="Old prefix, e.g. old-site.example/wiki" onChange={set('from')} />
        <Textfield placeholder="New prefix" onChange={set('to')} />
      </Stack>)}
      <Button appearance="primary" isDisabled={state.busy} onClick={run}>Plan dry run</Button>
      {state.busy && <Spinner />}
      {state.error && <SectionMessage appearance="error" title="Could not plan"><Text>{state.error}</Text></SectionMessage>}
      {plan && (<Stack space="space.200">
        <Text weight="bold">{planHeadline(plan)}</Text>
        {plan.summary.pagesChanged > 0 && <Text>Diff preview for up to 20 changed pages.</Text>}
        {plan.conflicts.map((c, i) => (
          <SectionMessage key={`c${i}`} appearance="warning" title={c.code}><Text>{c.message}</Text></SectionMessage>
        ))}
        {plan.pages.filter((p) => p.status === 'patch').slice(0, 20).map((p) => (
          <Stack key={p.id} space="space.050">
            <Text weight="bold">{`${p.spaceKey} / ${p.title}`}</Text>
            <CodeBlock language="diff" text={previewText(p.diff, 4000).text} />
          </Stack>
        ))}
        <Text weight="bold">Rollback manifest</Text>
        {rollback && <Artifact file={rollback} loadPage={(page) => call('getRollbackPage', page)} />}
      </Stack>)}
    </Stack>
  );
};

const ExportPanel = ({ scope, staleDays }) => {
  const [state, setState] = useState({ busy: false, error: '', out: null });
  const run = async (format) => {
    setState({ busy: true, error: '', out: null });
    try { setState({ busy: false, error: '', out: await call('exportReport', { format, scope, staleDays }) }); }
    catch (err) { setState({ busy: false, error: err.message, out: null }); }
  };
  return (
    <Stack space="space.200">
      <ButtonGroup>
        <Button onClick={() => run('csv')}>Export CSV</Button>
        <Button onClick={() => run('markdown')}>Export Markdown</Button>
        <Button onClick={() => run('json')}>Export JSON</Button>
      </ButtonGroup>
      {state.busy && <Spinner />}
      {state.error && <SectionMessage appearance="error" title="Export failed"><Text>{state.error}</Text></SectionMessage>}
      {state.out && <Artifact file={state.out} loadPage={(page) => call('getExportPage', page)} />}
    </Stack>
  );
};

const RovoMcpPanel = ({ report, spaceKey }) => {
  const [twgByPage, setTwgByPage] = useState({});
  const [twgBusy, setTwgBusy] = useState(false);
  const [rovoNote, setRovoNote] = useState('');
  const ranked = useMemo(() => rankTopRiskPages(report, twgByPage, 8), [report, twgByPage]);

  const loadOwners = async () => {
    setTwgBusy(true);
    const next = { ...twgByPage };
    const top = rankTopRiskPages(report, twgByPage, 5);
    await Promise.all(top.map(async (item) => {
      try {
        next[item.pageId] = await call('getPageTeamworkContext', { pageId: item.pageId });
      } catch {
        next[item.pageId] = { twgStatus: 'unavailable', owners: [], contributors: [], teams: [], linkedPages: [] };
      }
    }));
    setTwgByPage(next);
    setTwgBusy(false);
  };

  const launch = async (prompt) => {
    try {
      const res = await openRovoSteward(spaceKey ? `${prompt} (space: ${spaceKey})` : prompt);
      setRovoNote(res.message);
    } catch (err) {
      setRovoNote(err.message || 'Could not open Rovo Chat.');
    }
  };

  const rows = ranked.map((r) => {
    const summary = summarizeTwgContext({
      twgStatus: r.twgStatus, owners: r.owners, contributors: r.contributors, teams: r.teams, linkedPages: Array.from({ length: r.twgLinkedPages }),
    });
    return {
      key: r.pageId,
      cells: [
        { key: 'score', content: <Lozenge appearance={r.tier === 'critical' || r.tier === 'high' ? 'removed' : 'inprogress'}>{`${r.blastRadiusScore} (${r.tier})`}</Lozenge> },
        { key: 'page', content: `${r.spaceKey} / ${r.pageTitle}` },
        { key: 'defects', content: `${r.totalFindings} (${r.highFindings} high)` },
        { key: 'owners', content: summary.ownersText },
        { key: 'teams', content: summary.teamsText },
        { key: 'twg', content: <Lozenge appearance={summary.appearance}>{summary.status}</Lozenge> },
      ],
    };
  });

  const firstTwgWarning = useMemo(
    () => Object.values(twgByPage).map((t) => (Array.isArray(t?.warnings) && t.warnings.length ? t.warnings[0] : '')).find(Boolean) || '',
    [twgByPage],
  );

  return (
    <Stack space="space.200">
      <SectionMessage appearance="information" title="LinkGuard Steward (Rovo Agent & Skill)">
        <Text>Launch the read-only Rovo Agent backed by the linkguard-triage-playbook skill and 4 GET actions. Zero pages are modified and zero data leaves Atlassian.</Text>
      </SectionMessage>
      <Stack space="space.100">
        <Text weight="bold">Conversation starters</Text>
        <Inline space="space.100" shouldWrap>
          {ROVO_AGENT_STARTERS.map((starter) => (
            <Button key={starter} onClick={() => launch(starter)}>{starter}</Button>
          ))}
        </Inline>
        {rovoNote && <Text>{rovoNote}</Text>}
      </Stack>
      <Stack space="space.100">
        <Inline space="space.100">
          <Heading as="h3">Teamwork Graph ownership blast radius</Heading>
          <Button isDisabled={twgBusy || ranked.length === 0} onClick={loadOwners}>
            {twgBusy ? 'Loading Teamwork Graph...' : 'Load Teamwork Graph owners'}
          </Button>
        </Inline>
        {firstTwgWarning && (
          <SectionMessage appearance="warning" title="Teamwork Graph notice">
            <Text>{firstTwgWarning}</Text>
          </SectionMessage>
        )}
        <DynamicTable
          caption="Highest-risk pages ranked by Context Blast Radius"
          head={{ cells: ['Blast radius', 'Page', 'Findings', 'Owners', 'Teams', 'TWG status'].map((c) => ({ key: c, content: c })) }}
          rows={rows}
          emptyView="No defective pages found in this scope."
        />
      </Stack>
      <Stack space="space.100">
        <Heading as="h3">External IDE &amp; Rovo MCP setup</Heading>
        <Text>Site admins can enable LinkGuard MCP tools under Atlassian Administration -&gt; Apps -&gt; Sites -&gt; Connected apps -&gt; LinkGuard, then connect MCP clients (Claude Code, Cursor, VS Code) to:</Text>
        <CodeBlock language="text" text={mcpEndpointFor()} />
      </Stack>
    </Stack>
  );
};

const Audit = ({ spaceKey }) => {
  const [state, setState] = useState({ loading: true, error: '', report: null, history: [] });
  const [filters, setFilters] = useState(emptyFilters());
  const [staleDays, setStaleDays] = useState('180');
  const scan = async () => {
    setState({ loading: true, error: '', report: null, history: [] });
    try {
      const res = spaceKey ? await call('scanSpace', { spaceKey, staleDays }) : await call('scanSite', { staleDays });
      setState({ loading: false, error: '', report: res.report, history: res.history || [], tier: res.tier });
    } catch (err) { setState({ loading: false, error: err.message, code: err.code, report: null, history: [] }); }
  };
  useEffect(() => { scan(); }, [spaceKey]);
  if (state.loading) return <Stack space="space.100"><Spinner /><Text>Scanning pages. Nothing leaves Atlassian.</Text></Stack>;
  if (state.error) return <Stack space="space.100">
    <SectionMessage appearance="error" title={state.code === 'unlicensed' ? 'Subscription required' : 'Scan failed'}><Text>{state.error}</Text></SectionMessage>
    <Textfield aria-label="Staleness threshold in days" type="number" min={1} max={3650} value={staleDays} onChange={(e) => setStaleDays(e.target.value)} />
    <Button onClick={scan}>Try again</Button>
  </Stack>;
  const { report } = state;
  return (
    <Stack space="space.300">
      <Heading as="h1">{spaceKey ? `LinkGuard: ${spaceKey}` : 'LinkGuard: whole site'}</Heading>
      {report.partial && <SectionMessage appearance="warning" title="Partial scan"><Text>{report.partialReason}</Text></SectionMessage>}
      {licenseLabel(state.tier) && <Text>{licenseLabel(state.tier)}</Text>}
      <KpiCards summary={report.summary} />
      <Tabs id="linkguard-tabs">
        <TabList>
          <Tab>Score</Tab><Tab>Findings</Tab><Tab>Bulk link rewrite</Tab><Tab>Export</Tab><Tab>Rovo &amp; MCP</Tab>
        </TabList>
        <TabPanel>
          <ScoreBreakdown summary={report.summary} />
          {state.history.length > 0 && <LineChart title="Readiness trend" xAccessor="at" yAccessor="score"
            data={state.history.map(({ at, score }) => ({ at: at.replace('T', ' ').slice(0, 19), score }))} />}
        </TabPanel>
        <TabPanel>{report.truncated && <Text>{`Showing ${report.findings.length} of ${report.findingsTotal} findings. The export contains all findings for its snapshot.`}</Text>}<FindingsTable findings={report.findings} filters={filters} setFilters={setFilters} spaces={report.summary.spacesDetail} /></TabPanel>
        <TabPanel><RewritePanel spaceKey={spaceKey} scopeKeys={report.summary.spacesDetail.slice(0, 10).map((s) => s.key)} /></TabPanel>
        <TabPanel><ExportPanel staleDays={report.options.staleDays} scope={spaceKey ? { type: 'space', spaceKey } : { type: 'site' }} /></TabPanel>
        <TabPanel><RovoMcpPanel report={report} spaceKey={spaceKey} /></TabPanel>
      </Tabs>
      <Inline space="space.100">
        <Label labelFor="stale-days">Staleness threshold in days</Label>
        <Textfield id="stale-days" type="number" min={1} max={3650} value={staleDays} onChange={(e) => setStaleDays(e.target.value)} />
        <Button onClick={scan}>Scan again</Button>
      </Inline>
    </Stack>
  );
};

const PageHealth = ({ pageId }) => {
  const [state, setState] = useState({ loading: true, error: '', data: null, twg: null });
  const [rovoNote, setRovoNote] = useState('');
  useEffect(() => {
    let active = true;
    Promise.all([
      call('getPageHealth', { pageId }),
      call('getPageTeamworkContext', { pageId }).catch(() => ({
        twgStatus: 'unavailable', owners: [], contributors: [], teams: [], linkedPages: [],
      })),
    ]).then(([data, twg]) => {
      if (active) setState({ loading: false, error: '', data, twg });
    }).catch((err) => {
      if (active) setState({ loading: false, error: err.message, data: null, twg: null });
    });
    return () => { active = false; };
  }, [pageId]);
  if (state.loading) return <Spinner />;
  if (state.error) return <SectionMessage appearance="error" title="Page health unavailable"><Text>{state.error}</Text></SectionMessage>;
  const { data, twg } = state;
  const h = data.health;
  const band = scoreBand(data.readinessScore);
  const twgSummary = summarizeTwgContext(twg);
  const askSteward = async () => {
    try {
      const res = await openRovoSteward(rovoPromptForPage({ pageId, title: data.title, spaceKey: data.spaceKey }));
      setRovoNote(res.message);
    } catch (err) {
      setRovoNote(err.message || 'Could not open Rovo Chat.');
    }
  };
  return (
    <Stack space="space.150">
      <Text weight="bold">{data.title}</Text>
      <Inline space="space.100" shouldWrap>
        <Lozenge appearance={band.appearance}>{`Space readiness ${data.readinessScore}/100`}</Lozenge>
        <Lozenge appearance={twgSummary.appearance}>{twgSummary.statusLabel}</Lozenge>
      </Inline>
      {h && (<Stack space="space.050">
        <Text>{`Inbound links: ${h.inbound}. Outbound links: ${h.outbound}.`}</Text>
        <Text>{freshnessText(h)}</Text>
        <Text>{`Broken links: ${h.brokenLinks}. Broken anchors: ${h.brokenAnchors}.`}</Text>
      </Stack>)}
      <Stack space="space.050">
        <Text weight="bold">Teamwork Graph context</Text>
        <Text>{`Owners: ${twgSummary.ownersText}`}</Text>
        <Text>{`Top contributors: ${twgSummary.contributorsText}`}</Text>
        <Text>{`Teams: ${twgSummary.teamsText} • TWG linked pages: ${twgSummary.linkedCount}`}</Text>
        {twgSummary.warning && (
          <SectionMessage appearance="warning" title="Teamwork Graph notice">
            <Text>{twgSummary.warning}</Text>
          </SectionMessage>
        )}
      </Stack>
      <Inline space="space.100">
        <Button appearance="primary" onClick={askSteward}>Ask LinkGuard Steward</Button>
      </Inline>
      {rovoNote && <Text>{rovoNote}</Text>}
      {data.findings.map((f) => (<Text key={f.id}>{`${f.severity.toUpperCase()}: ${f.message}`}</Text>))}
      {data.findings.length === 0 && <Text>{data.partial ? 'The audit did not find issues in the available coverage.' : 'No issues found on this page.'}</Text>}
      {data.findingsTotal > data.findings.length && <Text>More findings are available in the space report.</Text>}
    </Stack>
  );
};

const App = () => {
  const context = useProductContext();
  if (!context) return <Spinner />;
  const ext = context.extension || {};
  if (ext.type === 'confluence:contentBylineItem') return <PageHealth pageId={String(ext.content.id)} />;
  const spaceKey = ext.space && ext.space.key;
  return <Audit key={spaceKey || 'site'} spaceKey={spaceKey} />;
};

ForgeReconciler.render(<React.StrictMode><App /></React.StrictMode>);
