// Runs Listening Party on a computer. No npm packages needed (Node 18+).
// The site itself is in lib/app.js; the hosted version is worker.mjs.
// Friends on the same Wi-Fi/hotspot can open http://<this-computer-ip>:PORT.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { createApp } = require('./lib/app');

loadEnv(path.join(__dirname, '.env'));
const PORT = Number(process.env.PORT || 8888);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data'); // git-ignored
const DATA_FILE = path.join(DATA_DIR, 'party.json');
const RAW_DIR = path.join(DATA_DIR, 'raw');

const rawFile = (url) => path.join(RAW_DIR, `${crypto.createHash('sha256').update(url).digest('hex').slice(0, 24)}.json`);
let flushTimer = null;
const store = {
  load() {
    if (!fs.existsSync(DATA_FILE)) return {};
    return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  },
  save(state) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    // Write then rename, so a crash can't leave half a file.
    fs.writeFileSync(`${DATA_FILE}.tmp`, JSON.stringify(state, null, 2));
    fs.renameSync(`${DATA_FILE}.tmp`, DATA_FILE);
  },
  rawGet(url) {
    try { return JSON.parse(fs.readFileSync(rawFile(url), 'utf8')); } catch { return null; }
  },
  rawPut(url, body) {
    fs.mkdirSync(RAW_DIR, { recursive: true });
    fs.writeFileSync(rawFile(url), JSON.stringify({ url, at: Date.now(), body }));
  },
  scheduleFlush(ms) {
    clearTimeout(flushTimer);
    flushTimer = setTimeout(() => app.background(), ms);
  },
};

const app = createApp({
  store,
  config: {
    clientId: process.env.SPOTIFY_CLIENT_ID,
    hostPassword: process.env.HOST_PASSWORD,
    // Spotify requires loopback redirect URIs to use 127.0.0.1, not "localhost".
    redirectUri: process.env.REDIRECT_URI || `http://127.0.0.1:${PORT}/callback`,
    lanUrls,
    apiBase: process.env.SPOTIFY_API_BASE, // these three: tests only
    embedBase: process.env.SPOTIFY_EMBED_BASE,
    accountsBase: process.env.SPOTIFY_ACCOUNTS_BASE,
  },
});

function lanUrls() {
  return Object.values(os.networkInterfaces()).flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal)
    .map((i) => `http://${i.address}:${PORT}`);
}

const STATIC = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'] };
const LOOPBACK = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];

http.createServer(async (req, res) => {
  try {
    const hasBody = !['GET', 'HEAD'].includes(req.method);
    const request = new Request(new URL(req.url, `http://${req.headers.host || 'localhost'}`), {
      method: req.method, headers: req.headers, ...(hasBody ? { body: Readable.toWeb(req), duplex: 'half' } : {}),
    });
    const ip = req.socket.remoteAddress;
    const out = await app.handle(request, { local: LOOPBACK.includes(ip), ip });
    if (out) {
      res.writeHead(out.status, Object.fromEntries(out.headers));
      return res.end(Buffer.from(await out.arrayBuffer()));
    }
    const file = req.method === 'GET' && STATIC[request.url.replace(/^https?:\/\/[^/]+/, '').split('?')[0]];
    if (!file) return res.writeHead(404).end('Not found');
    res.writeHead(200, { 'Content-Type': `${file[1]}; charset=utf-8` });
    res.end(fs.readFileSync(path.join(__dirname, 'public', file[0])));
  } catch (e) {
    console.error(e);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
}).listen(PORT, '0.0.0.0', () => {
  console.log(`\nListening Party is running.`);
  console.log(`  You (host):  http://127.0.0.1:${PORT}`);
  for (const u of lanUrls()) console.log(`  Same network: ${u}`);
  if (!process.env.HOST_PASSWORD) console.log('\n  Tip: set HOST_PASSWORD in .env to manage the party from your phone.');
  console.log('');
});

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
}
