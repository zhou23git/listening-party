// Tests lib/app.js against a fake Spotify, with in-memory storage.
// Covers the paths the Cloudflare version depends on: password host, a
// Spotify sign-in that survives a restart mid-login, and building a playlist.

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { createApp } = require('../lib/app');

const id22 = (c) => c.repeat(22);

function fakeSpotify() {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    calls.push({ method: req.method, url: req.url, body });
    const send = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
    if (req.url === '/accounts/api/token') return send(200, { access_token: 'tok', refresh_token: 'ref', expires_in: 3600 });
    if (req.url === '/api/me') return send(200, { id: 'josh', display_name: 'Josh' });
    if (req.url === '/api/me/playlists' && req.method === 'POST') return send(201, { id: id22('P'), name: JSON.parse(body).name, external_urls: { spotify: 'https://open.spotify.com/playlist/x' } });
    if (req.url.startsWith(`/api/playlists/${id22('P')}/items`)) return send(201, { snapshot_id: 's' });
    send(404, { error: { message: 'not found' } });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const base = `http://127.0.0.1:${server.address().port}`;
    resolve({ server, calls, base });
  }));
}

function memoryStorage() {
  let saved = null;
  return { load: async () => (saved ? structuredClone(saved) : null), save: async (s) => { saved = structuredClone(s); }, peek: () => saved };
}

const quiet = { info() {}, warn() {}, error() {} };

test('password host, sign-in across a restart, and building a playlist', async () => {
  const sp = await fakeSpotify();
  const env = {
    SPOTIFY_CLIENT_ID: 'cid', HOST_PASSWORD: 'pw', REDIRECT_URI: 'https://party.example/callback',
    SPOTIFY_API_BASE: `${sp.base}/api`, SPOTIFY_ACCOUNTS_BASE: `${sp.base}/accounts`, SPOTIFY_EMBED_BASE: `${sp.base}/embed`,
  };
  const storage = memoryStorage();
  let app = createApp({ env, storage, log: quiet });
  const call = async (method, path, body, cookie) => {
    const res = await app.handle(new Request(`https://party.example${path}`, {
      method, body: body ? JSON.stringify(body) : undefined, headers: cookie ? { cookie } : {}, redirect: 'manual',
    }));
    return res;
  };

  try {
    // Unknown paths fall through to static file serving.
    assert.equal(await call('GET', '/style.css'), null);

    // A guest is not the host and can't do host things.
    let st = await (await call('GET', '/api/state')).json();
    assert.equal(st.host, false);
    assert.equal(st.needsPassword, true);
    assert.equal(st.canSignIn, true); // https redirect
    assert.equal((await call('GET', '/login')).status, 403);

    // Wrong then right password.
    assert.equal((await call('POST', '/api/host-login', { password: 'nope' })).status, 403);
    const ok = await call('POST', '/api/host-login', { password: 'pw' });
    assert.equal(ok.status, 200);
    const setCookie = ok.headers.get('set-cookie');
    assert.match(setCookie, /Secure/);
    const cookie = setCookie.split(';')[0];
    st = await (await call('GET', '/api/state', null, cookie)).json();
    assert.equal(st.host, true);

    // Start Spotify sign-in, then "restart" (Cloudflare unloading the object).
    const login = await call('GET', '/login', null, cookie);
    assert.equal(login.status, 302);
    const loc = new URL(login.headers.get('location'));
    assert.equal(loc.searchParams.get('redirect_uri'), 'https://party.example/callback');
    app = createApp({ env, storage, log: quiet });
    const cb = await call('GET', `/callback?code=abc&state=${loc.searchParams.get('state')}`);
    assert.equal(cb.status, 302);
    assert.equal(storage.peek().user, 'Josh');
    assert.deepEqual(storage.peek().pendingLogins, {});
    // The same state can't be used twice.
    assert.equal((await call('GET', `/callback?code=abc&state=${loc.searchParams.get('state')}`)).status, 400);

    // A friend pastes songs; the host starts the party.
    const added = await (await call('POST', '/api/sources', { name: 'Ana', input: `spotify:track:${id22('a')} https://open.spotify.com/track/${id22('b')}` })).json();
    assert.equal(added.count, 2);
    const started = await (await call('POST', '/api/start', { name: 'Trip' }, cookie)).json();
    assert.equal(started.added, 2);
    assert.equal(storage.peek().playlist.total, 2);
    assert.ok(sp.calls.some((c) => c.url.startsWith(`/api/playlists/${id22('P')}/items`)));

    // Bad input is a 400, not a crash.
    assert.equal((await call('POST', '/api/sources', { name: 'X', input: 'hello' })).status, 400);
  } finally {
    sp.server.close();
  }
});

test('missing Client ID gives a clear error', async () => {
  const app = createApp({ env: {}, storage: memoryStorage(), log: quiet });
  const res = await app.handle(new Request('https://x/api/state'));
  assert.equal(res.status, 500);
  assert.match((await res.json()).error, /Client ID/);
});
