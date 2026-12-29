const test = require('node:test');
const assert = require('node:assert');
const { createApp } = require('../lib/app');
const { createFake, uri, MINE, FRIEND, BLOCKED, GONE } = require('./fake-spotify');

console.log = () => {}; // the app logs every event

async function setup(t) {
  const fake = createFake();
  const port = await fake.listen();
  t.after(() => { fake.server.closeAllConnections(); fake.server.close(); });
  const base = `http://127.0.0.1:${port}`;
  const saved = { json: null, raw: new Map(), flush: null };
  const site = {
    fake, saved, cookie: '',
    boot(config = {}) {
      site.app = createApp({
        config: { clientId: 'c', hostPassword: 'pw', publicUrl: 'https://party.test', apiBase: `${base}/v1`, embedBase: `${base}/embed`, accountsBase: base, ...config },
        store: {
          load: () => JSON.parse(saved.json || '{}'), save: (s) => { saved.json = JSON.stringify(s); },
          rawGet: (u) => saved.raw.get(u), rawPut: (u, body) => saved.raw.set(u, { at: Date.now(), body }),
          scheduleFlush: (ms) => { saved.flush = ms; },
        },
      });
    },
    async call(method, path, body, headers = {}) {
      const res = await site.app.handle(new Request(`https://party.test${path}`, {
        method, headers: { cookie: site.cookie, ...headers }, body: body && JSON.stringify(body),
      }), { local: false, ip: '1.2.3.4' });
      return { status: res.status, headers: res.headers, body: await res.json().catch(() => ({})) };
    },
    async host() {
      const r = await site.call('POST', '/api/host-login', { password: 'pw' });
      site.cookie = r.headers.get('set-cookie').split(';')[0];
      return r;
    },
    async signIn() {
      const to = new URL((await site.call('GET', '/login')).headers.get('location'));
      assert.equal(to.searchParams.get('redirect_uri'), 'https://party.test/callback');
      return site.call('GET', `/callback?code=x&state=${to.searchParams.get('state')}`);
    },
    add: (name, id) => site.call('POST', '/api/sources', { name, input: `https://open.spotify.com/playlist/${id}` }),
    state: () => JSON.parse(saved.json),
  };
  site.boot();
  return site;
}

test('strangers cannot run the party, and guessing the password gets blocked', async (t) => {
  const s = await setup(t);
  for (const [m, p] of [['GET', '/login'], ['POST', '/api/start'], ['PATCH', '/api/sources'], ['DELETE', '/api/sources?id=x'], ['POST', '/api/logout'], ['POST', '/api/client-id'], ['GET', '/api/my-playlists']]) {
    assert.equal((await s.call(m, p, m === 'GET' ? undefined : {})).status, 403, p);
  }
  assert.deepEqual(Object.keys((await s.call('GET', '/api/state')).body).sort(), ['host', 'needsPassword', 'sources']);
  for (let i = 0; i < 10; i++) assert.equal((await s.call('POST', '/api/host-login', { password: 'no' })).status, 403);
  assert.equal((await s.call('POST', '/api/host-login', { password: 'pw' })).status, 429);
});

test('host cookie is secure, and other sites cannot press the buttons', async (t) => {
  const s = await setup(t);
  assert.match((await s.host()).headers.get('set-cookie'), /HttpOnly.*Secure/);
  assert.equal((await s.call('POST', '/api/new-party', {}, { origin: 'https://evil.test' })).status, 403);
  assert.equal((await s.call('POST', '/api/new-party', {}, { origin: 'https://party.test' })).status, 200);
});

test('sign-in survives a restart partway through', async (t) => {
  const s = await setup(t);
  await s.host();
  const to = new URL((await s.call('GET', '/login')).headers.get('location'));
  s.boot();
  const back = `/callback?code=x&state=${to.searchParams.get('state')}`;
  assert.equal((await s.call('GET', back)).status, 302);
  assert.equal((await s.call('GET', '/api/state')).body.user, 'Josh');
  assert.equal((await s.call('GET', back)).status, 400, 'a sign-in link works once');
});

test('client ID can be entered on the site', async (t) => {
  const s = await setup(t);
  s.boot({ clientId: '' });
  await s.host();
  assert.equal((await s.call('GET', '/api/state')).body.needsClientId, true);
  assert.equal((await s.call('POST', '/api/client-id', { clientId: 'nope' })).status, 400);
  assert.equal((await s.call('POST', '/api/client-id', { clientId: 'ab'.repeat(16) })).status, 200);
  assert.equal((await s.signIn()).status, 302);
});

test('whole party: own list, friend list via embed, blocked list, add mid-party', async (t) => {
  const s = await setup(t);
  await s.host(); await s.signIn();
  assert.equal((await s.add('Josh', MINE)).body.count, 120);
  const friend = (await s.add('Sam', FRIEND)).body;
  assert.deepEqual([friend.count, friend.capped, friend.label], [100, true, "Friend's jams"]);
  assert.equal(s.saved.raw.size, 1, 'raw page kept');
  const blocked = (await s.add('Ana', BLOCKED)).body;
  assert.equal(blocked.locked, true);
  assert.equal((await s.add('Bo', GONE)).status, 404);
  // Two taps on Start make one playlist.
  const starts = await Promise.all([s.call('POST', '/api/start', {}), s.call('POST', '/api/start', {})]);
  assert.deepEqual(starts.map((r) => r.status).sort(), [200, 409]);
  assert.equal(s.fake.created.length, 1);
  assert.equal(s.fake.created[0].uris.length, 240);
  assert.equal(new Set(s.fake.created[0].uris).size, 220);
  // Unlock with the host's own copy, which mixes it in.
  const r = await s.call('POST', '/api/retry', { id: blocked.id, copyId: MINE });
  assert.match(r.body.note, /Mixed 360 songs/);
  assert.equal(s.fake.created[0].uris.length, 600);
  await s.call('POST', '/api/new-party', {});
  assert.equal((await s.call('GET', '/api/state')).body.history[0].total, 600);
});

test('a big party finishes over several requests, within the call budget', async (t) => {
  const s = await setup(t);
  await s.host(); await s.signIn();
  const paste = (p, n) => Array.from({ length: n }, (_, i) => uri(p, i)).join('\n');
  await s.call('POST', '/api/sources', { name: 'A', input: paste('a', 4000) });
  await s.call('POST', '/api/sources', { name: 'B', input: paste('b', 4000) });
  s.fake.calls = 0;
  const r = await s.call('POST', '/api/start', {});
  assert.ok(s.fake.calls <= 41, `${s.fake.calls} calls`);
  assert.equal(r.body.added, 8000);
  assert.ok(r.body.queued > 0 && s.saved.flush);
  while (s.state().queue.length) { s.fake.calls = 0; await s.app.background(); assert.ok(s.fake.calls <= 41); }
  assert.equal(new Set(s.fake.created[0].uris).size, 8000);
  assert.equal(s.fake.created[0].uris.length, 8000);
});

test('Spotify failing partway loses and duplicates nothing', async (t) => {
  const s = await setup(t);
  await s.host(); await s.signIn();
  s.fake.mine = 450;
  await s.add('Josh', MINE);
  let n = 0;
  s.fake.fail = () => ++n > 2;
  const r = await s.call('POST', '/api/start', {});
  assert.equal(r.status, 200);
  assert.match(r.body.problem, /hiccup/);
  assert.equal(r.body.queued, 250);
  s.boot(); // restart while songs are queued
  s.fake.fail = null;
  await s.app.background();
  assert.equal(s.fake.created.length, 1);
  assert.equal(s.fake.created[0].uris.length, 450);
  assert.equal(new Set(s.fake.created[0].uris).size, 450);
});

test('an expired Spotify sign-in asks the host to sign in again', async (t) => {
  const s = await setup(t);
  await s.host();
  s.fake.expiresIn = 0;
  await s.signIn();
  s.fake.expired = true;
  const r = await s.call('POST', '/api/sources', { name: 'A', input: `spotify:album:${MINE}` });
  assert.equal(r.body.locked, true);
  assert.equal((await s.call('GET', '/api/state')).body.user, null);
});
