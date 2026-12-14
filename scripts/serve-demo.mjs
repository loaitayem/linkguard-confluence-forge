// Serves this folder on 127.0.0.1 so the demo's ES modules load (browsers block
// module scripts from file:// URLs). Usage: node scripts/serve-demo.mjs [port]
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const types = { '.html': 'text/html; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json' };

export function createDemoServer(base = root) {
  return http.createServer(async (req, res) => {
    try {
      const { pathname } = new URL(req.url, 'http://127.0.0.1');
      let rel = decodeURIComponent(pathname);
      if (rel.endsWith('/')) rel += 'index.html';
      const full = path.resolve(base, '.' + rel);
      if (full !== base && !full.startsWith(base + path.sep)) { res.writeHead(403).end('Forbidden'); return; }
      const data = await fs.readFile(full);
      res.writeHead(200, { 'Content-Type': types[path.extname(full)] || 'application/octet-stream' });
      res.end(data);
    } catch { res.writeHead(404).end('Not found'); }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.argv[2] || 8765);
  createDemoServer().listen(port, '127.0.0.1', () => console.log(`Demo: http://127.0.0.1:${port}/demo/index.html`));
}
