// Headless Chrome driver over the DevTools protocol (Node's built-in WebSocket).
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

export async function chromeAvailable() {
  try { await fs.access(CHROME_PATH); return true; } catch { return false; }
}

export async function withChrome(fn) {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'linkguard-chrome-'));
  const proc = spawn(CHROME_PATH, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  try {
    const wsUrl = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error(`Chrome did not start: ${buf}`)), 15000);
      proc.stderr.on('data', (c) => {
        buf += c.toString('utf8');
        const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
        if (m) { clearTimeout(timer); resolve(m[1]); }
      });
      proc.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Chrome exited (${code}): ${buf}`)); });
    });
    const origin = wsUrl.replace(/^ws:\/\//, 'http://').replace(/\/devtools\/browser\/.*$/, '');
    const targets = await (await fetch(`${origin}/json/list`)).json();
    const page = targets.find((t) => t.type === 'page');
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.addEventListener('open', resolve, { once: true }); ws.addEventListener('error', reject, { once: true }); });

    let id = 0;
    const pending = new Map();
    const problems = [];
    const requests = [];
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
        return;
      }
      if (msg.method === 'Runtime.exceptionThrown') problems.push(`exception: ${msg.params.exceptionDetails.text} ${msg.params.exceptionDetails.exception?.description || ''}`);
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') problems.push(`console.error: ${msg.params.args.map((a) => a.value ?? a.description).join(' ')}`);
      if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') problems.push(`log: ${msg.params.entry.text} ${msg.params.entry.url || ''}`);
      if (msg.method === 'Network.loadingFailed') problems.push(`network failure: ${msg.params.errorText}`);
      if (msg.method === 'Network.responseReceived') {
        requests.push({ url: msg.params.response.url, status: msg.params.response.status });
        if (msg.params.response.status >= 400) problems.push(`http ${msg.params.response.status}: ${msg.params.response.url}`);
      }
    });
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const myId = ++id; pending.set(myId, { resolve, reject });
      ws.send(JSON.stringify({ id: myId, method, params }));
    });
    const evaluate = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(`evaluate failed: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
      return r.result.value;
    };
    const waitFor = async (expression, timeoutMs = 10000) => {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        if (await evaluate(expression)) return true;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`Timed out waiting for: ${expression}`);
    };
    await send('Runtime.enable'); await send('Log.enable'); await send('Network.enable'); await send('Page.enable');
    try { await send('Page.setDownloadBehavior', { behavior: 'deny' }); } catch { /* deprecated in some builds */ }
    try { return await fn({ send, evaluate, waitFor, problems, requests }); } finally { ws.close(); }
  } finally {
    const exited = proc.exitCode !== null || proc.signalCode !== null
      ? Promise.resolve()
      : new Promise((resolve) => {
        const timer = setTimeout(resolve, 2000);
        proc.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    try { proc.kill('SIGKILL'); } catch { /* already exited */ }
    await exited;
    await fs.rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  }
}
