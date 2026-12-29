// Listening Party app logic, written against the web-standard Request /
// Response API so the same code runs in two places:
//
// - server.js: a plain Node server on your own computer (state in data/party.json)
// - src/worker.js: Cloudflare Workers, with state in a Durable Object
//
// What each host provides (see createApp):
//   env       SPOTIFY_CLIENT_ID, HOST_PASSWORD, REDIRECT_URI, and test overrides
//   storage   { load(): Promise<object|null>, save(state): Promise<void> }
//   isLocal   (request) => true if the request comes from the machine itself
//   lanUrls   () => addresses friends on the same Wi-Fi can use (Node only)
//   log       optional logger, defaults to console

const crypto = require('node:crypto');
const { Buffer } = require('node:buffer');
const { mix, coverLength } = require('./mix');

const SCOPES = 'playlist-read-private playlist-read-collaborative playlist-modify-private playlist-modify-public';
const MAX_PLAYLIST = 10000; // Spotify's playlist size limit
const EMBED_CAP = 100; // Spotify's embed player has shown at most 100 songs
const LOGIN_TTL = 15 * 60 * 1000; // a Spotify sign-in has to finish within 15 minutes

function httpError(status, message) { return Object.assign(new Error(message), { status }); }

function json(status, data, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}
function html(status, body) {
  return new Response(body, { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}
function redirect(location) {
  return new Response(null, { status: 302, headers: { Location: location } });
}

function createApp({ env, storage, isLocal = () => false, lanUrls = () => [], log = console }) {
  const CLIENT_ID = env.SPOTIFY_CLIENT_ID;
  const PORT = Number(env.PORT || 8888);
  // Spotify requires loopback redirect URIs to use 127.0.0.1, not "localhost".
  const REDIRECT_URI = env.REDIRECT_URI || `http://127.0.0.1:${PORT}/callback`;
  const API = env.SPOTIFY_API_BASE || 'https://api.spotify.com/v1'; // override only for tests
  const EMBED = env.SPOTIFY_EMBED_BASE || 'https://open.spotify.com/embed'; // override only for tests
  const ACCOUNTS = env.SPOTIFY_ACCOUNTS_BASE || 'https://accounts.spotify.com';
  const HOST_PASSWORD = env.HOST_PASSWORD || '';
  const hostToken = HOST_PASSWORD && crypto.createHash('sha256').update(`lp-host:${HOST_PASSWORD}:${CLIENT_ID}`).digest('hex');

  // ---------- state ----------
  let state = null;
  let loading = null;
  async function ready() {
    if (state) return;
    loading = loading || storage.load().then((saved) => {
      state = { sources: [], playlist: null, history: [], auth: null, user: null, pendingLogins: {}, ...(saved || {}) };
    });
    await loading;
  }
  const save = () => storage.save(state);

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
    await save();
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
        log.warn(`Spotify rate limit on ${method} ${url}, waiting ${wait}s`);
        await new Promise((r) => setTimeout(r, wait * 1000));
        continue;
      }
      const text = await res.text();
      const data = text ? JSON.parse(text) : {};
      if (!res.ok) throw httpError(res.status, data.error?.message || `Spotify error ${res.status}`);
      return data;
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
      if (!res.ok) {
        log.warn(`Embed read for ${id} got HTTP ${res.status}`);
        return null;
      }
      const page = await res.text();
      const m = page.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
      if (!m) {
        log.warn(`Embed read for ${id}: page had no song data (Spotify may have changed it)`);
        return null;
      }
      const entity = JSON.parse(m[1])?.props?.pageProps?.state?.data?.entity;
      const uris = (entity?.trackList || []).map((t) => t?.uri).filter((u) => /^spotify:track:[A-Za-z0-9]{22}$/.test(u || ''));
      if (!uris.length) return null;
      return { name: entity.name || 'playlist', uris, capped: uris.length >= EMBED_CAP };
    } catch (e) {
      log.warn(`Embed read failed for ${id}: ${e.message}`);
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

  // ---------- host check ----------
  // The host is anyone on the machine running the server (Node only), or
  // anyone who entered HOST_PASSWORD.
  function isHost(req) {
    if (isLocal(req)) return true;
    const m = (req.headers.get('cookie') || '').match(/(?:^|;\s*)lp_host=([a-f0-9]{64})/);
    return !!(hostToken && m && crypto.timingSafeEqual(Buffer.from(m[1]), Buffer.from(hostToken)));
  }

  async function readBody(req) {
    const raw = await req.text();
    if (raw.length > 2_000_000) throw httpError(413, 'Too much text.');
    try { return raw ? JSON.parse(raw) : {}; } catch { throw httpError(400, 'Bad request.'); }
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
      await save();
      log.error(`Mixing in ${src.name}'s music failed: ${e.message}`);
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
      await save();
    }
    log.info(`Added ${tracks.length} songs to playlist ${state.playlist.id} (now ${state.playlist.total})`);
    return tracks.length;
  }

  const routes = {
    'GET /login': async (req) => {
      if (!isHost(req)) throw httpError(403, 'Only the host can sign in.');
      const verifier = crypto.randomBytes(48).toString('base64url');
      const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
      const st = crypto.randomBytes(12).toString('hex');
      // Kept in saved state (not memory): on Cloudflare the server can be
      // unloaded while the host is on Spotify's sign-in page.
      const now = Date.now();
      for (const [k, v] of Object.entries(state.pendingLogins)) if (now - v.at > LOGIN_TTL) delete state.pendingLogins[k];
      state.pendingLogins[st] = { verifier, at: now };
      await save();
      const q = new URLSearchParams({
        client_id: CLIENT_ID, response_type: 'code', redirect_uri: REDIRECT_URI, scope: SCOPES,
        state: st, code_challenge_method: 'S256', code_challenge: challenge,
      });
      return redirect(`${ACCOUNTS}/authorize?${q}`);
    },

    'GET /callback': async (req, url) => {
      const st = url.searchParams.get('state');
      const pending = st && state.pendingLogins[st];
      if (!pending || Date.now() - pending.at > LOGIN_TTL || !url.searchParams.get('code')) {
        log.warn(`Spotify sign-in callback failed: ${url.searchParams.get('error') || 'unknown or expired state'}`);
        return html(400, 'Login failed or was cancelled. <a href="/">Back</a>');
      }
      delete state.pendingLogins[st];
      await tokenRequest({
        grant_type: 'authorization_code', code: url.searchParams.get('code'),
        redirect_uri: REDIRECT_URI, code_verifier: pending.verifier,
      });
      const me = await spotify('GET', '/me');
      state.user = me.display_name || me.id;
      state.userId = me.id;
      await save();
      log.info(`Host signed in to Spotify as ${state.user}`);
      return redirect('/');
    },

    'GET /api/state': async (req) => json(200, {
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
    }),

    'POST /api/sources': async (req) => {
      const { name, input } = await readBody(req);
      if (typeof name !== 'string' || !name.trim()) throw httpError(400, 'Add your name.');
      const parsed = parseInput(typeof input === 'string' ? input : '');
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
      await save();
      log.info(`Added source from ${src.name}: ${src.tracks.length} songs${src.locked ? ' (locked)' : ''}${src.viaEmbed ? ' (via embed page)' : ''}`);
      const note = src.locked
        ? (state.auth
          ? `Got it. ${state.user || 'The host'} needs access to this one before it joins the mix (see the tips above).`
          : 'Got it. It will load once the host signs in to Spotify.')
        : await mixInIfLive(src);
      return json(200, { ...publicSource(src), note });
    },

    'PATCH /api/sources': async (req) => {
      if (!isHost(req)) throw httpError(403, 'Only the host can change weights.');
      const { id, weight } = await readBody(req);
      const s = state.sources.find((x) => x.id === id);
      if (!s) throw httpError(404, 'Not found.');
      s.weight = Math.max(0, Math.min(10, Number(weight) || 0));
      await save();
      return json(200, publicSource(s));
    },

    'DELETE /api/sources': async (req, url) => {
      if (!isHost(req)) throw httpError(403, 'Only the host can remove playlists.');
      state.sources = state.sources.filter((x) => x.id !== url.searchParams.get('id'));
      await save();
      return json(200, {});
    },

    // Start the party: a brand-new playlist covering everyone's songs.
    'POST /api/start': async (req) => {
      if (!isHost(req)) throw httpError(403, 'Only the host can start the party.');
      if (state.playlist) throw httpError(409, 'This party already has a playlist. Start a new party first.');
      const { name } = await readBody(req);
      const total = coverLength(state.sources);
      if (!total) throw httpError(400, 'Add at least one playlist with a weight above 0.');
      const created = await spotify('POST', '/me/playlists', {
        name: String(name || 'Road Trip Mix').slice(0, 100),
        public: false,
        description: 'Made with Listening Party',
      });
      state.playlist = { id: created.id, url: created.external_urls?.spotify, name: created.name, total: 0 };
      for (const s of state.sources) if (s.tracks.length) s.added = true;
      await save();
      log.info(`Party started: playlist ${created.id} "${created.name}", ${state.sources.length} sources`);
      const added = await appendMix(state.sources, total);
      return json(200, { playlist: state.playlist, added });
    },

    // Close out this party so the next one gets a fresh playlist.
    'POST /api/new-party': async (req) => {
      if (!isHost(req)) throw httpError(403, 'Only the host can start a new party.');
      if (state.playlist) state.history.unshift({ ...state.playlist, at: new Date().toISOString() });
      state.playlist = null;
      state.sources = [];
      await save();
      log.info('New party: sources cleared');
      return json(200, {});
    },

    // Mix in anything added while the playlist couldn't be updated.
    'POST /api/sync': async (req) => {
      if (!isHost(req)) throw httpError(403, 'Only the host can do that.');
      if (!state.playlist) throw httpError(400, 'Start the party first.');
      const pending = state.sources.filter((s) => !s.added);
      pending.forEach((s) => (s.added = true));
      let n = 0;
      try {
        if (pending.length) n = await appendMix(state.sources, coverLength(state.sources, pending));
      } catch (e) {
        pending.forEach((s) => (s.added = false));
        await save();
        throw e;
      }
      return json(200, { added: n });
    },

    // Host: retry a locked playlist, or point it at a copy in the host's account.
    'POST /api/retry': async (req) => {
      if (!isHost(req)) throw httpError(403, 'Only the host can do that.');
      const { id, copyId } = await readBody(req);
      const src = state.sources.find((x) => x.id === id);
      if (!src) throw httpError(404, 'Not found.');
      if (copyId && !/^[A-Za-z0-9]{22}$/.test(copyId)) throw httpError(400, 'Bad playlist id.');
      await loadSource(src, copyId || src.playlistId);
      await save();
      if (src.locked) throw httpError(403, `Still can't read "${src.label}". Accept their collaborator invite, or save a copy to your library and pick it here.`);
      const note = await mixInIfLive(src);
      return json(200, { ...publicSource(src), note });
    },

    // Host: own playlists, to pick a saved copy of a friend's playlist.
    'GET /api/my-playlists': async (req) => {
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
      return json(200, out);
    },

    'POST /api/host-login': async (req, url) => {
      const { password } = await readBody(req);
      const ok = HOST_PASSWORD && typeof password === 'string' &&
        crypto.timingSafeEqual(crypto.createHash('sha256').update(password).digest(), crypto.createHash('sha256').update(HOST_PASSWORD).digest());
      if (!ok) {
        log.warn('Wrong host password attempt');
        await new Promise((r) => setTimeout(r, 1000));
        throw httpError(403, 'Wrong password.');
      }
      const secure = url.protocol === 'https:' ? '; Secure' : '';
      return json(200, {}, { 'Set-Cookie': `lp_host=${hostToken}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${60 * 60 * 24 * 60}${secure}` });
    },

    'POST /api/logout': async (req) => {
      if (!isHost(req)) throw httpError(403, 'Only the host can sign out.');
      state.auth = null; state.user = null;
      await save();
      log.info('Host signed out of Spotify');
      return json(200, {});
    },
  };

  // Returns a Response for app routes, or null so the host can serve static files.
  async function handle(req) {
    const url = new URL(req.url);
    const route = routes[`${req.method} ${url.pathname}`];
    if (!route) return null;
    if (!CLIENT_ID) {
      log.error('Missing SPOTIFY_CLIENT_ID');
      return json(500, { error: 'The site is missing its Spotify Client ID setting (see README).' });
    }
    try {
      await ready();
      return await route(req, url);
    } catch (e) {
      if (!e.status) log.error(`${req.method} ${url.pathname} failed:`, e.stack || e.message);
      else if (e.status >= 500 || e.status === 429) log.warn(`${req.method} ${url.pathname}: ${e.status} ${e.message}`);
      return json(e.status || 500, { error: e.message });
    }
  }

  return { handle, config: { REDIRECT_URI, HOST_PASSWORD, PORT } };
}

function publicSource(s) {
  return {
    id: s.id, name: s.name, label: s.label, weight: s.weight, count: s.tracks.length,
    added: !!s.added, locked: !!s.locked, capped: !!s.capped, link: s.playlistId ? `https://open.spotify.com/playlist/${s.playlistId}` : s.albumId ? `https://open.spotify.com/album/${s.albumId}` : null,
  };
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

module.exports = { createApp, parseInput };
