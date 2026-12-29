// Listening Party: a tiny local server. No npm packages needed (Node 18+).
//
// - Each listening party gets its own new Spotify playlist. Once a party has
//   started, music added on the fly is mixed in and appended automatically.
// - Only the host (Josh) signs in to Spotify, on this computer.
// - Friends on the same Wi-Fi/hotspot can open http://<this-computer-ip>:PORT
//   to add their songs. Weights and building the playlist are host-only
//   (requests from this computer).
// - Uses Spotify's PKCE login, so no client secret is needed at all.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const { mix, coverLength } = require('./lib/mix');

loadEnv(path.join(__dirname, '.env'));
const CLIENT_ID = process.env.SPOTIFY_CLIENT_ID;
const PORT = Number(process.env.PORT || 8888);
// Spotify requires loopback redirect URIs to use 127.0.0.1, not "localhost".
const REDIRECT_URI = process.env.REDIRECT_URI || `http://127.0.0.1:${PORT}/callback`;
const SCOPES = 'playlist-read-private playlist-read-collaborative playlist-modify-private playlist-modify-public';
const DATA_FILE = path.join(__dirname, 'data', 'party.json');
const API = process.env.SPOTIFY_API_BASE || 'https://api.spotify.com/v1'; // override only for tests
const EMBED = process.env.SPOTIFY_EMBED_BASE || 'https://open.spotify.com/embed'; // override only for tests
const EMBED_CAP = 100; // Spotify's embed player has shown at most 100 songs
const ACCOUNTS = process.env.SPOTIFY_ACCOUNTS_BASE || 'https://accounts.spotify.com';

if (!CLIENT_ID) {
  console.error('Missing SPOTIFY_CLIENT_ID. Copy .env.example to .env and fill it in (see README).');
  process.exit(1);
}

// ---------- state (saved to data/party.json, which git ignores) ----------
let state = { sources: [], playlist: null, history: [], auth: null, user: null };
const MAX_PLAYLIST = 10000; // Spotify's playlist size limit
try { state = { ...state, ...JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) }; } catch {}
function save() {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  fs.writeFileSync(DATA_FILE, JSON.stringify(state, null, 2));
}
const pendingLogins = new Map(); // state param -> PKCE verifier

// ---------- Spotify helpers ----------
async function tokenRequest(params) {
  const res = await fetch(`${ACCOUNTS}/api/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: CLIENT_ID, ...params }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(`Spotify login failed: ${body.error_description || body.error}`);
  state.auth = {
    access: body.access_token,
    refresh: body.refresh_token || state.auth?.refresh,
    expires: Date.now() + (body.expires_in - 60) * 1000,
  };
  save();
}

async function spotify(method, url, body) {
  if (!state.auth) throw httpError(401, 'Sign in to Spotify first.');
  if (Date.now() > state.auth.expires) {
    await tokenRequest({ grant_type: 'refresh_token', refresh_token: state.auth.refresh });
  }
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(url.startsWith('http') ? url : API + url, {
      method,
      headers: { Authorization: `Bearer ${state.auth.access}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 429) {
      const wait = Number(res.headers.get('retry-after') || 2);
      await new Promise((r) => setTimeout(r, wait * 1000));
      continue;
    }
    const text = await res.text();
    const json = text ? JSON.parse(text) : {};
    if (!res.ok) throw httpError(res.status, json.error?.message || `Spotify error ${res.status}`);
    return json;
  }
  throw httpError(429, 'Spotify is rate limiting us. Try again in a minute.');
}

// Spotify (Feb 2026 rules) only returns songs for playlists the signed-in
// user owns or collaborates on. Others come back 403 / without items.
async function readPlaylist(id) {
  const meta = await spotify('GET', `/playlists/${id}?fields=name,owner(display_name)`);
  const uris = [];
  let url = `/playlists/${id}/items?limit=50`;
  try {
    while (url) {
      const page = await spotify('GET', url);
      for (const row of page.items || []) {
        const it = row.item || row.track; // "track" is the deprecated name
        if (it && it.type === 'track' && it.uri && !it.uri.startsWith('spotify:local')) uris.push(it.uri);
      }
      url = page.next;
    }
  } catch (e) {
    if (e.status === 403 || e.status === 404) {
      throw Object.assign(httpError(403, `Spotify won't let apps read "${meta.name}" yet.`), { locked: true, name: meta.name });
    }
    throw e;
  }
  return { name: meta.name, owner: meta.owner?.display_name, uris };
}

// Fallback for friends' playlists: Spotify's public embed player page lists
// the songs without any login. Unofficial (not part of the Web API, and
// against Spotify's developer terms), capped at ~100 songs, and may break if
// Spotify changes the page. Returns null if it can't be read.
async function readPlaylistEmbed(id) {
  try {
    const res = await fetch(`${EMBED}/playlist/${id}`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36' },
    });
    if (!res.ok) return null;
    const html = await res.text();
    const m = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
    if (!m) return null;
    const entity = JSON.parse(m[1])?.props?.pageProps?.state?.data?.entity;
    const uris = (entity?.trackList || []).map((t) => t?.uri).filter((u) => /^spotify:track:[A-Za-z0-9]{22}$/.test(u || ''));
    if (!uris.length) return null;
    return { name: entity.name || 'playlist', uris, capped: uris.length >= EMBED_CAP };
  } catch (e) {
    console.warn(`Embed read failed for ${id}: ${e.message}`);
    return null;
  }
}

// Albums are readable by any signed-in app, unlike other people's playlists.
async function readAlbum(id) {
  const album = await spotify('GET', `/albums/${id}`);
  const uris = [];
  let page = album.tracks;
  while (page) {
    for (const t of page.items || []) if (t?.uri && !t.uri.startsWith('spotify:local')) uris.push(t.uri);
    page = page.next ? await spotify('GET', page.next) : null;
  }
  const artist = (album.artists || []).map((a) => a.name).join(', ');
  return { name: artist ? `${album.name} (${artist})` : album.name, uris };
}

// Accepts a playlist or album link, or any pile of pasted song links / URIs.
function parseInput(text) {
  const al = text.match(/album[/:]([A-Za-z0-9]{22})/);
  const pl = text.match(/playlist[/:]([A-Za-z0-9]{22})/);
  const tracks = [...text.matchAll(/track[/:]([A-Za-z0-9]{22})/g)].map((m) => `spotify:track:${m[1]}`);
  if (tracks.length) return { tracks };
  if (pl) return { playlistId: pl[1] };
  if (al) return { albumId: al[1] };
  return {};
}

// ---------- HTTP ----------
function httpError(status, message) { return Object.assign(new Error(message), { status }); }
// The host is anyone on this computer, or anyone who entered HOST_PASSWORD.
const HOST_PASSWORD = process.env.HOST_PASSWORD || '';
const hostToken = HOST_PASSWORD && crypto.createHash('sha256').update(`lp-host:${HOST_PASSWORD}:${CLIENT_ID}`).digest('hex');
const isLocal = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
function isHost(req) {
  if (isLocal(req)) return true;
  const m = (req.headers.cookie || '').match(/(?:^|;\s*)lp_host=([a-f0-9]{64})/);
  return !!(hostToken && m && crypto.timingSafeEqual(Buffer.from(m[1]), Buffer.from(hostToken)));
}

function send(res, status, data, type = 'application/json') {
  res.writeHead(status, { 'Content-Type': type });
  res.end(type === 'application/json' ? JSON.stringify(data) : data);
}

async function readBody(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 2_000_000) throw httpError(413, 'Too much text.');
  }
  return raw ? JSON.parse(raw) : {};
}

function publicSource(s) {
  return {
    id: s.id, name: s.name, label: s.label, weight: s.weight, count: s.tracks.length,
    added: !!s.added, locked: !!s.locked, capped: !!s.capped, link: s.playlistId ? `https://open.spotify.com/playlist/${s.playlistId}` : s.albumId ? `https://open.spotify.com/album/${s.albumId}` : null,
  };
}

// Try to read a source's playlist. Unreadable ones are kept as "locked"
// until the host gets access (collaborator invite or a saved copy).
async function loadSource(src, playlistId = src.playlistId) {
  try {
    if (src.albumId && playlistId === src.playlistId) {
      const a = await readAlbum(src.albumId);
      if (!a.uris.length) throw httpError(400, `"${a.name}" has no songs.`);
      Object.assign(src, { tracks: a.uris, label: `💿 ${a.name}`, locked: false });
      return;
    }
    const p = await readPlaylist(playlistId);
    if (!p.uris.length) throw httpError(400, `"${p.name}" has no songs.`);
    Object.assign(src, { tracks: p.uris, label: p.name, locked: false, playlistId });
  } catch (e) {
    if (e.locked || e.status === 401) {
      // Not readable through the API: try the public embed page instead.
      const emb = !src.albumId && playlistId === src.playlistId ? await readPlaylistEmbed(playlistId) : null;
      if (emb) {
        Object.assign(src, { tracks: emb.uris, label: emb.name, locked: false, viaEmbed: true, capped: emb.capped });
        return;
      }
    }
    if (e.locked) Object.assign(src, { locked: true, label: e.name });
    else if (e.status === 401) Object.assign(src, { locked: true, label: src.label || (src.albumId ? 'album link' : 'playlist link') });
    else throw e;
  }
}

// If the party has started, mix a newly readable source into the playlist.
async function mixInIfLive(src) {
  if (!state.playlist || !state.auth || !src.tracks.length || src.added) return '';
  try {
    src.added = true;
    const n = await appendMix(state.sources, coverLength(state.sources, [src]));
    return `Mixed ${n} songs into the playlist.`;
  } catch (e) {
    src.added = false;
    save();
    return `Saved, but couldn't update the playlist yet: ${e.message}`;
  }
}

// Mix `length` songs from everyone at the current weights and add them to
// the end of this party's playlist. Each block keeps the ratios, so the
// playlist as a whole keeps them too (and Spotify's shuffle won't skew it).
async function appendMix(sources, length) {
  const room = MAX_PLAYLIST - state.playlist.total;
  const { tracks } = mix(sources, Math.min(length, room));
  for (let i = 0; i < tracks.length; i += 100) {
    await spotify('POST', `/playlists/${state.playlist.id}/items`, { uris: tracks.slice(i, i + 100) });
    state.playlist.total += Math.min(100, tracks.length - i);
    save();
  }
  return tracks.length;
}

const routes = {
  'GET /login': async (req, res) => {
    if (!isHost(req)) throw httpError(403, 'Only the host can sign in.');
    const verifier = crypto.randomBytes(48).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const st = crypto.randomBytes(12).toString('hex');
    pendingLogins.set(st, verifier);
    const q = new URLSearchParams({
      client_id: CLIENT_ID, response_type: 'code', redirect_uri: REDIRECT_URI, scope: SCOPES,
      state: st, code_challenge_method: 'S256', code_challenge: challenge,
    });
    res.writeHead(302, { Location: `${ACCOUNTS}/authorize?${q}` }).end();
  },

  'GET /callback': async (req, res, url) => {
    const verifier = pendingLogins.get(url.searchParams.get('state'));
    if (!verifier || !url.searchParams.get('code')) return send(res, 400, 'Login failed or was cancelled. <a href="/">Back</a>', 'text/html');
    pendingLogins.delete(url.searchParams.get('state'));
    await tokenRequest({
      grant_type: 'authorization_code', code: url.searchParams.get('code'),
      redirect_uri: REDIRECT_URI, code_verifier: verifier,
    });
    const me = await spotify('GET', '/me');
    state.user = me.display_name || me.id;
    state.userId = me.id;
    save();
    res.writeHead(302, { Location: '/' }).end();
  },

  'GET /api/state': async (req, res) => {
    send(res, 200, {
      host: isHost(req),
      user: state.user,
      sources: state.sources.map(publicSource),
      playlist: state.playlist,
      history: state.history.slice(0, 10),
      pending: state.sources.filter((s) => !s.added && s.tracks.length).length,
      needsPassword: !isHost(req) && !!HOST_PASSWORD,
      canSignIn: isLocal(req) || REDIRECT_URI.startsWith('https://'),
      startLength: coverLength(state.sources),
      lanUrls: lanUrls(),
    });
  },

  'POST /api/sources': async (req, res) => {
    const { name, input } = await readBody(req);
    if (!name?.trim()) throw httpError(400, 'Add your name.');
    const parsed = parseInput(input || '');
    const src = { id: crypto.randomUUID(), name: name.trim().slice(0, 40), weight: 1, tracks: [] };
    if (parsed.tracks) {
      src.tracks = [...new Set(parsed.tracks)];
      src.label = 'pasted songs';
    } else if (parsed.playlistId || parsed.albumId) {
      if (parsed.playlistId) src.playlistId = parsed.playlistId;
      else src.albumId = parsed.albumId;
      await loadSource(src);
    } else {
      throw httpError(400, "That doesn't look like a Spotify playlist, album, or song link.");
    }
    state.sources.push(src);
    save();
    const note = src.locked
      ? (state.auth
        ? `Got it. ${state.user || 'The host'} needs access to this one before it joins the mix (see the tips above).`
        : 'Got it. It will load once the host signs in to Spotify.')
      : await mixInIfLive(src);
    send(res, 200, { ...publicSource(src), note });
  },

  'PATCH /api/sources': async (req, res) => {
    if (!isHost(req)) throw httpError(403, 'Only the host can change weights.');
    const { id, weight } = await readBody(req);
    const s = state.sources.find((x) => x.id === id);
    if (!s) throw httpError(404, 'Not found.');
    s.weight = Math.max(0, Math.min(10, Number(weight) || 0));
    save();
    send(res, 200, publicSource(s));
  },

  'DELETE /api/sources': async (req, res, url) => {
    if (!isHost(req)) throw httpError(403, 'Only the host can remove playlists.');
    state.sources = state.sources.filter((x) => x.id !== url.searchParams.get('id'));
    save();
    send(res, 200, {});
  },

  // Start the party: a brand-new playlist covering everyone's songs.
  'POST /api/start': async (req, res) => {
    if (!isHost(req)) throw httpError(403, 'Only the host can start the party.');
    if (state.playlist) throw httpError(409, 'This party already has a playlist. Start a new party first.');
    const { name } = await readBody(req);
    const total = coverLength(state.sources);
    if (!total) throw httpError(400, 'Add at least one playlist with a weight above 0.');
    const created = await spotify('POST', '/me/playlists', {
      name: (name || 'Road Trip Mix').slice(0, 100),
      public: false,
      description: 'Made with Listening Party',
    });
    state.playlist = { id: created.id, url: created.external_urls?.spotify, name: created.name, total: 0 };
    for (const s of state.sources) if (s.tracks.length) s.added = true;
    save();
    const added = await appendMix(state.sources, total);
    send(res, 200, { playlist: state.playlist, added });
  },

  // Close out this party so the next one gets a fresh playlist.
  'POST /api/new-party': async (req, res) => {
    if (!isHost(req)) throw httpError(403, 'Only the host can start a new party.');
    if (state.playlist) state.history.unshift({ ...state.playlist, at: new Date().toISOString() });
    state.playlist = null;
    state.sources = [];
    save();
    send(res, 200, {});
  },

  // Mix in anything added while the playlist couldn't be updated.
  'POST /api/sync': async (req, res) => {
    if (!isHost(req)) throw httpError(403, 'Only the host can do that.');
    if (!state.playlist) throw httpError(400, 'Start the party first.');
    const pending = state.sources.filter((s) => !s.added);
    pending.forEach((s) => (s.added = true));
    let n = 0;
    try {
      if (pending.length) n = await appendMix(state.sources, coverLength(state.sources, pending));
    } catch (e) {
      pending.forEach((s) => (s.added = false));
      save();
      throw e;
    }
    send(res, 200, { added: n });
  },

  // Host: retry a locked playlist, or point it at a copy in the host's account.
  'POST /api/retry': async (req, res) => {
    if (!isHost(req)) throw httpError(403, 'Only the host can do that.');
    const { id, copyId } = await readBody(req);
    const src = state.sources.find((x) => x.id === id);
    if (!src) throw httpError(404, 'Not found.');
    await loadSource(src, copyId || src.playlistId);
    save();
    if (src.locked) throw httpError(403, `Still can't read "${src.label}". Accept their collaborator invite, or save a copy to your library and pick it here.`);
    const note = await mixInIfLive(src);
    send(res, 200, { ...publicSource(src), note });
  },

  // Host: own playlists, to pick a saved copy of a friend's playlist.
  'GET /api/my-playlists': async (req, res) => {
    if (!isHost(req)) throw httpError(403, 'Only the host can do that.');
    const out = [];
    let url = '/me/playlists?limit=50';
    while (url && out.length < 500) {
      const page = await spotify('GET', url);
      for (const p of page.items || []) {
        if (p && (!state.userId || p.owner?.id === state.userId || p.collaborative)) out.push({ id: p.id, name: p.name });
      }
      url = page.next;
    }
    send(res, 200, out);
  },

  'POST /api/host-login': async (req, res) => {
    const { password } = await readBody(req);
    const ok = HOST_PASSWORD && typeof password === 'string' &&
      crypto.timingSafeEqual(crypto.createHash('sha256').update(password).digest(), crypto.createHash('sha256').update(HOST_PASSWORD).digest());
    if (!ok) {
      await new Promise((r) => setTimeout(r, 1000));
      throw httpError(403, 'Wrong password.');
    }
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Set-Cookie': `lp_host=${hostToken}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${60 * 60 * 24 * 60}`,
    });
    res.end('{}');
  },

  'POST /api/logout': async (req, res) => {
    if (!isHost(req)) throw httpError(403, 'Only the host can sign out.');
    state.auth = null; state.user = null; save();
    send(res, 200, {});
  },
};

function lanUrls() {
  return Object.values(os.networkInterfaces()).flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal)
    .map((i) => `http://${i.address}:${PORT}`);
}

const STATIC = { '/': 'index.html', '/app.js': 'app.js', '/style.css': 'style.css' };
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    const route = routes[`${req.method} ${url.pathname}`];
    if (route) return await route(req, res, url);
    const file = STATIC[url.pathname];
    if (req.method === 'GET' && file) {
      return send(res, 200, fs.readFileSync(path.join(__dirname, 'public', file)), TYPES[path.extname(file)]);
    }
    send(res, 404, { error: 'Not found' });
  } catch (e) {
    if (!e.status) console.error(e);
    send(res, e.status || 500, { error: e.message });
  }
}).listen(PORT, '0.0.0.0', () => {
  console.log(`\nListening Party is running.`);
  console.log(`  You (host):  http://127.0.0.1:${PORT}`);
  for (const u of lanUrls()) console.log(`  Same network: ${u}`);
  console.log(`  Internet:     http://<your public IP>:${PORT}  (after port forwarding, see README)`);
  if (!HOST_PASSWORD) console.log('\n  Tip: set HOST_PASSWORD in .env to manage the party from your phone.');
  console.log('');
});

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
}
