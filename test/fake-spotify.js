// A stand-in for Spotify's API, sign-in and embed pages, for tests.
// `node test/fake-spotify.js 9999` runs it on its own.
const http = require('node:http');

const uri = (prefix, i) => `spotify:track:${(prefix + String(i).padStart(22, '0')).slice(0, 1) + String(i).padStart(21, '0')}`;
const MINE = 'M'.repeat(22), FRIEND = 'F'.repeat(22), BLOCKED = 'B'.repeat(22), GONE = 'G'.repeat(22), HEALTH = '37i9dQZF1DXcBWIGoYBM5M';

function createFake() {
  const fake = { created: [], fail: null, calls: 0, expired: false, mine: 120 };
  fake.server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const url = new URL(req.url, `http://${req.headers.host}`);
    const send = (status, body, headers = {}) => res.writeHead(status, headers).end(typeof body === 'string' ? body : JSON.stringify(body));
    const p = url.pathname;
    if (p === '/authorize') return send(302, '', { Location: `${url.searchParams.get('redirect_uri')}?code=abc&state=${url.searchParams.get('state')}` });
    if (p === '/api/token') {
      if (fake.expired) return send(400, { error: 'invalid_grant', error_description: 'Refresh token expired' });
      return send(200, { access_token: 'tok', refresh_token: 'ref', expires_in: fake.expiresIn ?? 3600 });
    }
    if (p.startsWith('/embed/playlist/')) {
      const id = p.split('/').pop();
      if (id !== FRIEND && id !== HEALTH) return send(404, 'nope');
      const trackList = Array.from({ length: 100 }, (_, i) => ({ uri: uri('e', i) }));
      return send(200, `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { state: { data: { entity: { name: "Friend's jams", trackList } } } } } })}</script>`);
    }
    fake.calls++;
    if (req.headers.authorization !== 'Bearer tok') return send(401, { error: { message: 'No token' } });
    if (p === '/v1/me') return send(200, { id: 'josh', display_name: 'Josh' });
    if (p === '/v1/me/playlists' && req.method === 'GET') return send(200, { items: [{ id: MINE, name: 'Mine', owner: { id: 'josh' } }], next: null });
    if (p === '/v1/me/playlists') {
      const pl = { id: `new${fake.created.length}`, name: JSON.parse(raw).name, uris: [] };
      fake.created.push(pl);
      return send(201, { id: pl.id, name: pl.name, external_urls: { spotify: 'https://open.spotify.com/playlist/x' } });
    }
    const m = p.match(/^\/v1\/playlists\/(\w+)(\/items)?$/);
    if (!m || m[1] === GONE) return send(404, { error: { message: 'Not found' } });
    if (req.method === 'POST') {
      if (fake.fail?.()) return send(500, { error: { message: 'Spotify hiccup' } });
      fake.created.find((x) => x.id === m[1]).uris.push(...JSON.parse(raw).uris);
      return send(201, {});
    }
    if (!m[2]) return send(200, { name: m[1] === MINE ? 'Mine' : 'Locked list' });
    if (m[1] !== MINE) return send(403, { error: { message: 'Forbidden' } });
    const offset = Number(url.searchParams.get('offset') || 0);
    const items = [];
    for (let i = offset; i < Math.min(offset + 50, fake.mine); i++) items.push({ item: { type: 'track', uri: uri('m', i) } });
    send(200, { items, next: offset + 50 < fake.mine ? `http://${req.headers.host}${p}?limit=50&offset=${offset + 50}` : null });
  });
  fake.listen = (port = 0) => new Promise((r) => fake.server.listen(port, '127.0.0.1', () => r(fake.server.address().port)));
  return fake;
}

module.exports = { createFake, uri, MINE, FRIEND, BLOCKED, GONE };
if (require.main === module) createFake().listen(Number(process.argv[2] || 9999));
