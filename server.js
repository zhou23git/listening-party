// Listening Party, run on your own computer. No npm packages needed (Node 18+).
//
// The app itself lives in lib/app.js and is shared with the Cloudflare
// version (src/worker.js). This file only adds what a home computer needs:
// a web server, the public/ files, state saved to data/party.json, and the
// rule that anyone on this computer counts as the host.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createApp } = require('./lib/app');

loadEnv(path.join(__dirname, '.env'));
const PORT = Number(process.env.PORT || 8888);
const DATA_FILE = path.join(__dirname, 'data', 'party.json');

if (!process.env.SPOTIFY_CLIENT_ID) {
  console.error('Missing SPOTIFY_CLIENT_ID. Copy .env.example to .env and fill it in (see README).');
  process.exit(1);
}

const storage = {
  async load() {
    try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch { return null; }
  },
  async save(state) {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify(state, null, 2));
  },
};

const LOCAL = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];
const app = createApp({
  env: process.env,
  storage,
  isLocal: (req) => LOCAL.includes(req.remoteAddress),
  lanUrls,
});

const STATIC = { '/': 'index.html', '/app.js': 'app.js', '/style.css': 'style.css' };
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || `127.0.0.1:${PORT}`}`);
    const file = STATIC[url.pathname];
    if (req.method === 'GET' && file) {
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] });
      return res.end(fs.readFileSync(path.join(__dirname, 'public', file)));
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const request = new Request(url, {
      method: req.method,
      headers: Object.entries(req.headers).flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => [k, x]) : [[k, v]])),
      body: ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks),
    });
    request.remoteAddress = req.socket.remoteAddress;
    const response = await app.handle(request);
    if (!response) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Not found' }));
    }
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (e) {
    console.error(e);
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Server error' }));
  }
}).listen(PORT, '0.0.0.0', () => {
  console.log(`\nListening Party is running.`);
  console.log(`  You (host):  http://127.0.0.1:${PORT}`);
  for (const u of lanUrls()) console.log(`  Same network: ${u}`);
  console.log(`  Internet:     http://<your public IP>:${PORT}  (after port forwarding, see README)`);
  if (!process.env.HOST_PASSWORD) console.log('\n  Tip: set HOST_PASSWORD in .env to manage the party from your phone.');
  console.log('');
});

function lanUrls() {
  return Object.values(os.networkInterfaces()).flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal)
    .map((i) => `http://${i.address}:${PORT}`);
}

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
}
