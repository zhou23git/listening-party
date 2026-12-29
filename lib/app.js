// Listening Party: everything the site does, with no knowledge of where it runs.
//
// server.js runs this on a computer (state in data/party.json) and worker.mjs
// runs it on Cloudflare (state in a Durable Object). Requests and responses are
// the standard web Request/Response objects, which both understand.
//
// - Each party gets its own new Spotify playlist. Once a party has started,
//   music added on the fly is mixed in and appended automatically.
// - Only the host signs in to Spotify (PKCE, so there is no client secret).
// - Songs to append go through state.queue, saved before anything is sent. If
//   Spotify fails partway, the rest stays queued and is retried, so a retry
//   never rebuilds the mix or makes a second playlist.

const crypto = require('node:crypto');
const { mix, coverLength } = require('./mix');

const SCOPES = 'playlist-read-private playlist-read-collaborative playlist-modify-private playlist-modify-public';
const EMBED_CAP = 100; // Spotify's embed player has shown at most 100 songs
const MAX_PLAYLIST = 10000; // Spotify's playlist size limit
const MAX_SOURCES = 200;
const MAX_TRACKS = 5000; // per person's link or paste
const BUDGET = 40; // Spotify calls per request; Cloudflare's free plan allows 50
const LOGIN_TTL = 15 * 60_000;
const RAW_TTL = 60 * 60_000;
const HEALTH_PLAYLIST = '37i9dQZF1DXcBWIGoYBM5M'; // Spotify's own "Today's Top Hits"

function httpError(status, message, extra) { return Object.assign(new Error(message), { status }, extra); }
const sha = (x) => crypto.createHash('sha256').update(x).digest();

function log(event, data = {}) {
  console.log(JSON.stringify({ time: new Date().toISOString(), event, ...data }));
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers } });
}
const redirect = (to) => new Response(null, { status: 302, headers: { Location: to, 'Cache-Control': 'no-store' } });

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

// Parse the embed page's HTML. Kept apart from fetching so that a saved page
// can be parsed again. Returns null if the page isn't in the expected shape.
function parseEmbed(html) {
  const m = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  if (!m) return null;
  let entity;
  try { entity = JSON.parse(m[1])?.props?.pageProps?.state?.data?.entity; } catch { return null; }
  const uris = (entity?.trackList || []).map((t) => t?.uri).filter((u) => /^spotify:track:[A-Za-z0-9]{22}$/.test(u || ''));
  if (!uris.length) return null;
  return { name: entity.name || 'playlist', uris, capped: uris.length >= EMBED_CAP };
}

// At most `max` hits per `ms` for each key. In memory: a restart only forgets.
function limiter(max, ms) {
  const hits = new Map();
  const recent = (key) => (hits.get(key) || []).filter((t) => t > Date.now() - ms);
  return {
    blocked: (key) => recent(key).length >= max,
    hit: (key) => {
      if (hits.size > 5000) hits.clear();
      hits.set(key, [...recent(key), Date.now()]);
    },
  };
}

// config: { clientId, hostPassword, publicUrl, redirectUri, lanUrls, apiBase, embedBase, accountsBase }
// store:  { load(), save(state), rawGet(url), rawPut(url, body), scheduleFlush(ms) }
function createApp({ config, store }) {
  const API = config.apiBase || 'https://api.spotify.com/v1';
  const EMBED = config.embedBase || 'https://open.spotify.com/embed';
  const ACCOUNTS = config.accountsBase || 'https://accounts.spotify.com';
  const HOST_PASSWORD = config.hostPassword || '';
  const REDIRECT_URI = config.redirectUri || `${config.publicUrl}/callback`;
  const SECURE = REDIRECT_URI.startsWith('https://');

  const state = {
    sources: [], playlist: null, history: [], auth: null, user: null, userId: null,
    clientId: null, queue: [], flushFailures: 0, logins: {}, ...store.load(),
  };
  const save = () => store.save(state);
  const clientId = () => config.clientId || state.clientId;

  // One change at a time, so a double tap on Start can't make two playlists.
  let tail = Promise.resolve();
  function exclusive(fn) {
    const run = tail.then(fn);
    tail = run.catch(() => {});
    return run;
  }

  const badLogins = limiter(10, 15 * 60_000);
  const adds = limiter(30, 10 * 60_000);

  // ---------- Spotify ----------
  async function tokenRequest(params) {
    const res = await fetch(`${ACCOUNTS}/api/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId(), ...params }),
      signal: AbortSignal.timeout(15000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      log('spotify_token_failed', { status: res.status, error: body.error, detail: body.error_description });
      // Sign-ins last 6 months at most (Spotify, 2026), then need redoing.
      if (body.error === 'invalid_grant' && params.grant_type === 'refresh_token') {
        state.auth = null; state.user = null; save();
        throw httpError(401, 'The Spotify sign-in has expired. The host needs to sign in again.');
      }
      throw httpError(502, `Spotify login failed: ${body.error_description || body.error || res.status}`);
    }
    state.auth = {
      access: body.access_token,
      refresh: body.refresh_token || state.auth?.refresh,
      expires: Date.now() + (body.expires_in - 60) * 1000,
    };
    save();
  }

  async function spotify(ctx, method, url, body) {
    if (!state.auth) throw httpError(401, 'Sign in to Spotify first.');
    if (Date.now() > state.auth.expires) {
      ctx.calls++;
      await tokenRequest({ grant_type: 'refresh_token', refresh_token: state.auth.refresh });
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      ctx.calls++;
      const res = await fetch(url.startsWith('http') ? url : API + url, {
        method,
        headers: { Authorization: `Bearer ${state.auth.access}`, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20000),
      });
      const text = await res.text();
      if (res.status === 429) {
        const wait = Number(res.headers.get('retry-after') || 2);
        log('spotify_rate_limited', { method, url, wait });
        if (wait > 5) throw httpError(429, 'Spotify is rate limiting us. Try again in a few minutes.', { retryAfter: wait });
        await new Promise((r) => setTimeout(r, wait * 1000));
        continue;
      }
      let data = {};
      try { data = text ? JSON.parse(text) : {}; } catch {}
      if (!res.ok) {
        log('spotify_error', { method, url, status: res.status, body: text.slice(0, 500) });
        throw httpError(res.status, data.error?.message || `Spotify error ${res.status}`);
      }
      return data;
    }
    throw httpError(429, 'Spotify is rate limiting us. Try again in a minute.');
  }

  // Spotify (Feb 2026 rules) only returns songs for playlists the signed-in
  // user owns or collaborates on. Others come back 403, or 404 for Spotify's own.
  async function readPlaylist(ctx, id) {
    let name = 'playlist link';
    const uris = [];
    let url = `/playlists/${id}/items?limit=50`;
    try {
      name = (await spotify(ctx, 'GET', `/playlists/${id}?fields=name`)).name || name;
      while (url && ctx.calls < BUDGET && uris.length < MAX_TRACKS) {
        const page = await spotify(ctx, 'GET', url);
        for (const row of page.items || []) {
          const it = row.item || row.track; // "track" is the deprecated name
          if (it && it.type === 'track' && it.uri && !it.uri.startsWith('spotify:local')) uris.push(it.uri);
        }
        url = page.next;
      }
    } catch (e) {
      if (e.status === 403 || e.status === 404) {
        throw httpError(e.status, e.status === 403 ? `Spotify won't let apps read "${name}" yet.` : "Spotify couldn't find that playlist. If it's private, make it public and try again.", { unreadable: true, name });
      }
      throw e;
    }
    return { name, uris, capped: !!url };
  }

  // Fallback for friends' playlists: Spotify's public embed player page lists
  // the songs without any login. Unofficial (not part of the Web API, and
  // against Spotify's developer terms), capped at ~100 songs, and may break if
  // Spotify changes the page. Pages are saved with their URL and fetch time,
  // and a page from the last hour is reused. Returns null if it can't be read.
  async function readPlaylistEmbed(ctx, id) {
    const url = `${EMBED}/playlist/${id}`;
    const saved = store.rawGet(url);
    if (saved && Date.now() - saved.at < RAW_TTL) {
      const parsed = parseEmbed(saved.body);
      if (parsed) return parsed;
    }
    try {
      ctx.calls++;
      const res = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36' },
        signal: AbortSignal.timeout(15000),
      });
      const html = await res.text();
      if (res.ok) store.rawPut(url, html);
      const parsed = res.ok ? parseEmbed(html) : null;
      log('embed_read', { url, status: res.status, bytes: html.length, songs: parsed?.uris.length || 0 });
      return parsed;
    } catch (e) {
      log('embed_failed', { url, error: String(e.stack || e) });
      return null;
    }
  }

  // Albums are readable by any signed-in app, unlike other people's playlists.
  async function readAlbum(ctx, id) {
    const album = await spotify(ctx, 'GET', `/albums/${id}`);
    const uris = [];
    let page = album.tracks;
    while (page) {
      for (const t of page.items || []) if (t?.uri && !t.uri.startsWith('spotify:local')) uris.push(t.uri);
      page = page.next ? await spotify(ctx, 'GET', page.next) : null;
    }
    const artist = (album.artists || []).map((a) => a.name).join(', ');
    return { name: artist ? `${album.name} (${artist})` : album.name, uris };
  }

  // ---------- parties ----------
  function publicSource(s) {
    return {
      id: s.id, name: s.name, label: s.label, weight: s.weight, count: s.tracks.length,
      added: !!s.added, locked: !!s.locked, capped: !!s.capped,
      link: s.playlistId ? `https://open.spotify.com/playlist/${s.playlistId}` : s.albumId ? `https://open.spotify.com/album/${s.albumId}` : null,
    };
  }

  // Try to read a source's playlist. Unreadable ones are kept as "locked"
  // until the host gets access (collaborator invite or a saved copy).
  async function loadSource(ctx, src, playlistId = src.playlistId) {
    const own = playlistId === src.playlistId;
    try {
      if (src.albumId && own) {
        const a = await readAlbum(ctx, src.albumId);
        if (!a.uris.length) throw httpError(400, `"${a.name}" has no songs.`);
        Object.assign(src, { tracks: a.uris, label: `💿 ${a.name}`, locked: false });
        return;
      }
      const p = await readPlaylist(ctx, playlistId);
      if (!p.uris.length) throw httpError(400, `"${p.name}" has no songs.`);
      Object.assign(src, { tracks: p.uris, label: p.name, locked: false, capped: p.capped, playlistId });
    } catch (e) {
      if (!e.unreadable && e.status !== 401) throw e;
      // Not readable through the API: try the public embed page instead.
      const emb = !src.albumId && own ? await readPlaylistEmbed(ctx, playlistId) : null;
      if (emb) {
        Object.assign(src, { tracks: emb.uris, label: emb.name, locked: false, viaEmbed: true, capped: emb.capped });
      } else if (e.status === 404) {
        throw e;
      } else {
        Object.assign(src, { locked: true, label: e.name && e.unreadable ? e.name : src.label || (src.albumId ? 'album link' : 'playlist link') });
      }
    }
  }

  // Mix `length` songs from everyone at the current weights and queue them for
  // the end of this party's playlist. Each block keeps the ratios, so the
  // playlist as a whole keeps them too (and Spotify's shuffle won't skew it).
  function queueMix(length) {
    const room = MAX_PLAYLIST - state.playlist.total - state.queue.length;
    const { tracks } = mix(state.sources, Math.max(0, Math.min(length, room)));
    state.queue.push(...tracks);
    state.flushFailures = 0;
    save();
    return tracks.length;
  }

  // Send queued songs to Spotify, 100 at a time. Whatever doesn't fit in this
  // request's budget is finished in the background.
  async function flush(ctx) {
    while (state.playlist && state.queue.length && ctx.calls < BUDGET) {
      const batch = state.queue.slice(0, 100);
      await spotify(ctx, 'POST', `/playlists/${state.playlist.id}/items`, { uris: batch });
      state.queue.splice(0, batch.length);
      state.playlist.total += batch.length;
      state.flushFailures = 0;
      save();
    }
    if (state.playlist && state.queue.length) store.scheduleFlush(1000);
  }

  // Flush, but treat a failure as "later" because the songs are safely queued.
  async function flushOrLater(ctx) {
    try {
      await flush(ctx);
      return '';
    } catch (e) {
      const n = ++state.flushFailures;
      save();
      log('flush_failed', { queued: state.queue.length, failures: n, error: String(e.stack || e) });
      // Signed out: signing in again flushes. Otherwise back off, then give up
      // until the host presses the button.
      if (e.status !== 401 && n <= 8) store.scheduleFlush(Math.max((e.retryAfter || 0) * 1000, 5000 * 2 ** n));
      return e.message;
    }
  }

  const background = () => exclusive(async () => {
    const before = state.queue.length;
    await flushOrLater({ calls: 0 });
    log('background_flush', { before, after: state.queue.length, total: state.playlist?.total ?? null });
  });

  // If the party has started, mix newly readable sources into the playlist.
  async function mixInIfLive(ctx, fresh) {
    if (!state.playlist) return '';
    const ready = fresh.filter((s) => s.tracks.length && !s.added);
    if (!ready.length) return '';
    ready.forEach((s) => (s.added = true));
    const n = queueMix(coverLength(state.sources, ready));
    const problem = await flushOrLater(ctx);
    return problem ? `Saved, but couldn't update the playlist yet: ${problem}` : `Mixed ${n} songs into the playlist.`;
  }

  // Can this server read Spotify's embed page? Checked at most every 10 minutes.
  let health = null;
  async function checkHealth() {
    if (!health || Date.now() - health.at > 10 * 60_000) {
      health = { at: Date.now() };
      const url = `${EMBED}/playlist/${HEALTH_PLAYLIST}`;
      try {
        const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(15000) });
        const songs = parseEmbed(await res.text())?.uris.length || 0;
        Object.assign(health, { ok: songs > 0, status: res.status, songs });
      } catch (e) {
        Object.assign(health, { ok: false, error: e.message });
      }
      log('health_embed', health);
    }
    return health;
  }

  // ---------- routes ----------
  const hostToken = HOST_PASSWORD && sha(`lp-host:${HOST_PASSWORD}`).toString('hex');
  // The host is anyone on this computer, or anyone who entered HOST_PASSWORD.
  function isHost(req, info) {
    if (info.local) return true;
    const m = (req.headers.get('cookie') || '').match(/(?:^|;\s*)lp_host=([a-f0-9]{64})/);
    return !!(hostToken && m && crypto.timingSafeEqual(Buffer.from(m[1]), Buffer.from(hostToken)));
  }

  async function readBody(req) {
    const raw = await req.text();
    if (raw.length > 500_000) throw httpError(413, 'Too much text.');
    let data;
    try { data = raw ? JSON.parse(raw) : {}; } catch {}
    if (!data || typeof data !== 'object') throw httpError(400, 'Bad request.');
    return data;
  }

  const findSource = (id) => {
    const s = state.sources.find((x) => x.id === id);
    if (!s) throw httpError(404, 'Not found.');
    return s;
  };

  // host: only the host. free: runs without waiting for other changes.
  const routes = {
    'GET /healthz': { free: true, run: async () => {
      const embed = await checkHealth();
      return json({ ok: true, passwordSet: !!HOST_PASSWORD, spotifyApp: !!clientId(), signedIn: !!state.auth, friendsPlaylists: embed });
    } },

    'GET /login': { host: true, run: async () => {
      if (!clientId()) throw httpError(400, 'Add the Spotify Client ID first.');
      const verifier = crypto.randomBytes(48).toString('base64url');
      const st = crypto.randomBytes(12).toString('hex');
      const now = Date.now();
      // Saved, because the server may restart while the host is at Spotify.
      state.logins = Object.fromEntries(Object.entries(state.logins).filter(([, l]) => l.expires > now));
      state.logins[st] = { verifier, expires: now + LOGIN_TTL };
      save();
      const q = new URLSearchParams({
        client_id: clientId(), response_type: 'code', redirect_uri: REDIRECT_URI, scope: SCOPES,
        state: st, code_challenge_method: 'S256', code_challenge: sha(verifier).toString('base64url'),
      });
      return redirect(`${ACCOUNTS}/authorize?${q}`);
    } },

    'GET /callback': { run: async (ctx, req, url) => {
      const st = url.searchParams.get('state') || '';
      const login = Object.hasOwn(state.logins, st) ? state.logins[st] : null;
      const code = url.searchParams.get('code');
      if (!login || login.expires < Date.now() || !code) {
        return new Response('Sign-in failed or was cancelled. <a href="/">Back</a>', { status: 400, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      }
      delete state.logins[st];
      save();
      await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI, code_verifier: login.verifier });
      try {
        const me = await spotify(ctx, 'GET', '/me');
        state.user = me.display_name || me.id;
        state.userId = me.id;
      } catch (e) {
        state.auth = null; save();
        throw e;
      }
      save();
      log('signed_in');
      await flushOrLater(ctx);
      return redirect('/');
    } },

    'GET /api/state': { free: true, run: async (ctx, req, url, info) => {
      const host = isHost(req, info);
      const base = {
        host, sources: state.sources.map(publicSource), needsPassword: !host && !!HOST_PASSWORD,
      };
      if (!host) return json(base);
      return json({
        ...base,
        user: state.user,
        playlist: state.playlist,
        history: state.history.slice(0, 10),
        pending: state.sources.filter((s) => !s.added && s.tracks.length).length,
        queued: state.queue.length,
        needsClientId: !clientId(),
        redirectUri: REDIRECT_URI,
        canSignIn: info.local || SECURE || url.hostname === '127.0.0.1',
        startLength: Math.min(MAX_PLAYLIST, coverLength(state.sources)),
        shareUrls: SECURE ? [new URL(REDIRECT_URI).origin] : config.lanUrls?.() || [],
      });
    } },

    'POST /api/client-id': { host: true, run: async (ctx, req) => {
      const { clientId: id } = await readBody(req);
      if (!/^[a-f0-9]{32}$/i.test(String(id || '').trim())) throw httpError(400, 'A Client ID is 32 letters and numbers. Copy it from your Spotify app page.');
      state.clientId = id.trim();
      save();
      return json({});
    } },

    'POST /api/sources': { run: async (ctx, req, url, info) => {
      if (!isHost(req, info)) {
        if (adds.blocked(info.ip)) throw httpError(429, "That's a lot of adds. Try again in a few minutes.");
        adds.hit(info.ip);
      }
      const { name, input } = await readBody(req);
      if (typeof name !== 'string' || !name.trim()) throw httpError(400, 'Add your name.');
      if (state.sources.length >= MAX_SOURCES) throw httpError(400, 'This party is full.');
      const parsed = parseInput(String(input || ''));
      const src = { id: crypto.randomUUID(), name: name.trim().slice(0, 40), weight: 1, tracks: [] };
      if (parsed.tracks) {
        src.tracks = [...new Set(parsed.tracks)].slice(0, MAX_TRACKS);
        src.label = 'pasted songs';
      } else if (parsed.playlistId || parsed.albumId) {
        if (parsed.playlistId) src.playlistId = parsed.playlistId;
        else src.albumId = parsed.albumId;
        await loadSource(ctx, src);
      } else {
        throw httpError(400, "That doesn't look like a Spotify playlist, album, or song link.");
      }
      state.sources.push(src);
      save();
      log('source_added', { id: src.id, songs: src.tracks.length, locked: !!src.locked, viaEmbed: !!src.viaEmbed });
      const note = src.locked
        ? (state.auth
          ? `Got it. ${state.user || 'The host'} needs access to this one before it joins the mix (see the tips above).`
          : 'Got it. It will load once the host signs in to Spotify.')
        : await mixInIfLive(ctx, [src]);
      return json({ ...publicSource(src), note });
    } },

    'PATCH /api/sources': { host: true, run: async (ctx, req) => {
      const { id, weight } = await readBody(req);
      const s = findSource(id);
      s.weight = Math.max(0, Math.min(10, Number(weight) || 0));
      save();
      return json(publicSource(s));
    } },

    'DELETE /api/sources': { host: true, run: async (ctx, req, url) => {
      state.sources = state.sources.filter((x) => x.id !== url.searchParams.get('id'));
      save();
      return json({});
    } },

    // Start the party: a brand-new playlist covering everyone's songs.
    'POST /api/start': { host: true, run: async (ctx, req) => {
      if (state.playlist) throw httpError(409, 'This party already has a playlist. Start a new party first.');
      const { name } = await readBody(req);
      const total = coverLength(state.sources);
      if (!total) throw httpError(400, 'Add at least one playlist with a weight above 0.');
      const created = await spotify(ctx, 'POST', '/me/playlists', {
        name: String(name || 'Road Trip Mix').slice(0, 100),
        public: false,
        description: 'Made with Listening Party',
      });
      state.playlist = { id: created.id, url: created.external_urls?.spotify, name: created.name, total: 0 };
      state.queue = [];
      for (const s of state.sources) if (s.tracks.length) s.added = true;
      const added = queueMix(total);
      const problem = await flushOrLater(ctx);
      log('party_started', { people: state.sources.length, songs: added, queued: state.queue.length });
      return json({ playlist: state.playlist, added, queued: state.queue.length, problem });
    } },

    // Close out this party so the next one gets a fresh playlist.
    'POST /api/new-party': { host: true, run: async () => {
      if (state.playlist) state.history.unshift({ ...state.playlist, at: new Date().toISOString() });
      state.history.length = Math.min(state.history.length, 50);
      Object.assign(state, { playlist: null, sources: [], queue: [], flushFailures: 0 });
      save();
      return json({});
    } },

    // Mix in anything added while the playlist couldn't be updated.
    'POST /api/sync': { host: true, run: async (ctx) => {
      if (!state.playlist) throw httpError(400, 'Start the party first.');
      const pending = state.sources.filter((s) => !s.added && s.tracks.length);
      pending.forEach((s) => (s.added = true));
      if (pending.length) queueMix(coverLength(state.sources, pending));
      const before = state.playlist.total;
      state.flushFailures = 0;
      const problem = await flushOrLater(ctx);
      if (problem) throw httpError(502, `Couldn't update the playlist yet: ${problem}`);
      return json({ added: state.playlist.total - before });
    } },

    // Host: retry a locked playlist, or point it at a copy in the host's account.
    'POST /api/retry': { host: true, run: async (ctx, req) => {
      const { id, copyId } = await readBody(req);
      if (copyId && !/^[A-Za-z0-9]{22}$/.test(copyId)) throw httpError(400, 'Bad playlist.');
      const src = findSource(id);
      await loadSource(ctx, src, copyId || src.playlistId);
      save();
      if (src.locked) throw httpError(403, `Still can't read "${src.label}". Accept their collaborator invite, or save a copy to your library and pick it here.`);
      const note = await mixInIfLive(ctx, [src]);
      return json({ ...publicSource(src), note });
    } },

    // Host: own playlists, to pick a saved copy of a friend's playlist.
    'GET /api/my-playlists': { host: true, run: async (ctx) => {
      const out = [];
      let url = '/me/playlists?limit=50';
      while (url && out.length < 500 && ctx.calls < BUDGET) {
        const page = await spotify(ctx, 'GET', url);
        for (const p of page.items || []) {
          if (p && (!state.userId || p.owner?.id === state.userId || p.collaborative)) out.push({ id: p.id, name: p.name });
        }
        url = page.next;
      }
      return json(out);
    } },

    'POST /api/host-login': { free: true, run: async (ctx, req, url, info) => {
      if (badLogins.blocked(info.ip)) throw httpError(429, 'Too many wrong passwords. Try again in 15 minutes.');
      const { password } = await readBody(req);
      if (!HOST_PASSWORD || typeof password !== 'string' || !crypto.timingSafeEqual(sha(password), sha(HOST_PASSWORD))) {
        badLogins.hit(info.ip);
        log('host_login_failed');
        throw httpError(403, 'Wrong password.');
      }
      return json({}, 200, {
        'Set-Cookie': `lp_host=${hostToken}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${60 * 60 * 24 * 60}${SECURE ? '; Secure' : ''}`,
      });
    } },

    'POST /api/logout': { host: true, run: async () => {
      state.auth = null; state.user = null; save();
      return json({});
    } },
  };

  // info: { local: is this the computer running the site?, ip }
  // Returns null for a path that isn't a route, so the caller can serve files.
  async function handle(req, info) {
    const url = new URL(req.url);
    const key = `${req.method} ${url.pathname}`;
    const route = Object.hasOwn(routes, key) ? routes[key] : null;
    if (!route) return null;
    try {
      // Other sites must not be able to press the host's buttons.
      const origin = req.headers.get('origin');
      if (req.method !== 'GET' && origin && origin !== 'null' && new URL(origin).host !== url.host) throw httpError(403, 'Wrong site.');
      if (route.host && !isHost(req, info)) throw httpError(403, 'Only the host can do that.');
      const run = () => route.run({ calls: 0 }, req, url, info);
      return await (route.free ? run() : exclusive(run));
    } catch (e) {
      if (!e.status) log('error', { route: key, error: String(e.stack || e) });
      return json({ error: e.status ? e.message : 'Something went wrong. Try again.' }, e.status || 500);
    }
  }

  // Songs left queued when the server last stopped.
  if (state.playlist && state.queue.length && state.auth) store.scheduleFlush(1000);

  return { handle, background };
}

module.exports = { createApp, parseEmbed, parseInput };
