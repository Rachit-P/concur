// Local static server for public/ (dev + end-to-end tests).
// Serves the real files; the only change is adding the local emulator origins to the CSP,
// because the published CSP (correctly) blocks http://127.0.0.1:9000 / :9099.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, normalize, extname } from 'node:path';

const PORT = Number(process.env.PORT || 5173);
const ROOT = new URL('../public/', import.meta.url).pathname;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml' };
const EMU = ['http://127.0.0.1:9000', 'ws://127.0.0.1:9000', 'http://127.0.0.1:9099', 'http://localhost:9000', 'ws://localhost:9000', 'http://localhost:9099'];

createServer(async (req, res) => {
  try {
    let path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (path.endsWith('/')) path += 'index.html';
    const file = normalize(join(ROOT, path));
    if (!file.startsWith(ROOT)) { res.writeHead(403).end(); return; }
    let body = await readFile(file);
    if (file.endsWith('index.html')) {
      body = body.toString('utf8')
        .replace("connect-src 'self'", `connect-src 'self' ${EMU.join(' ')}`)
        .replace("script-src 'self'", "script-src 'self' http://127.0.0.1:9000 http://localhost:9000");
    }
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(body);
  } catch {
    res.writeHead(404).end('not found');
  }
}).listen(PORT, '127.0.0.1', () => console.log(`Concur dev server: http://127.0.0.1:${PORT}/`));
