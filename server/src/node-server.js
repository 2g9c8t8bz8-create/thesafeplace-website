// Runs the whole site + booking system on Node.js (>= 22.13) with a local SQLite file.
// Used for local development and testing, and as a way to self-host on any small server.
//   PORT=8787 DB_PATH=./data/booking.db LINK_SECRET=... ADMIN_SETUP_TOKEN=... node server/src/node-server.js
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import { join, extname, normalize, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NodeD1 } from './db-node.js';
import { handleApi, handleScheduled } from './app.js';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '../..');
const PORT = Number(process.env.PORT || 8787);
const DB_PATH = process.env.DB_PATH || join(ROOT, 'server/data/booking.db');
if (DB_PATH !== ':memory:') mkdirSync(dirname(DB_PATH), { recursive: true });

const db = new NodeD1(DB_PATH);
db.migrate(join(ROOT, 'server/migrations'));

const env = { ...process.env };
if (!env.LINK_SECRET) {
  env.LINK_SECRET = 'dev-only-link-secret-change-me-0123456789abcdef';
  console.warn('LINK_SECRET not set: using an insecure development value.');
}
if (!env.PUBLIC_BASE_URL) env.PUBLIC_BASE_URL = `http://localhost:${PORT}`;

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.ico': 'image/x-icon', '.json': 'application/json', '.txt': 'text/plain' };
const PUBLIC_DENY = /^\/(server|node_modules|\.git|\.wrangler|package|wrangler|README|DEPLOY)/i;

async function serveStatic(pathname) {
  let p = decodeURIComponent(pathname);
  if (p.endsWith('/')) p += 'index.html';
  if (PUBLIC_DENY.test(p)) return null;
  const file = normalize(join(ROOT, p));
  if (!file.startsWith(ROOT)) return null;
  try {
    const s = await stat(file);
    if (s.isDirectory()) return serveStatic(pathname + '/');
    return { body: await readFile(file), type: MIME[extname(file).toLowerCase()] || 'application/octet-stream' };
  } catch {
    return null;
  }
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (url.pathname.startsWith('/api/')) {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
      const request = new Request(url, { method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : body });
      const response = await handleApi(request, env, db);
      const out = {};
      response.headers.forEach((v, k) => { out[k] = v; });
      res.writeHead(response.status, out);
      res.end(Buffer.from(await response.arrayBuffer()));
      return;
    }
    const file = await serveStatic(url.pathname);
    if (!file) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('Not found');
      return;
    }
    const headers = { 'content-type': file.type, 'x-content-type-options': 'nosniff' };
    if (url.pathname.startsWith('/admin') || url.pathname.startsWith('/manage')) Object.assign(headers, { 'cache-control': 'no-store', 'x-robots-tag': 'noindex' });
    res.writeHead(200, headers);
    res.end(file.body);
  } catch (err) {
    console.error(err);
    res.writeHead(500);
    res.end('Server error');
  }
});

server.listen(PORT, () => console.log(`The Safe Place running on http://localhost:${PORT}`));

// Same schedule as the Cloudflare cron trigger: every 15 minutes
const tick = () => handleScheduled(env, db).catch((e) => console.error('Scheduled job failed:', e));
setInterval(tick, 15 * 60 * 1000);
setTimeout(tick, 5000);

export { db, env, server };
