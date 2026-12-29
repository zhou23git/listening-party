// Runs Listening Party on Cloudflare, always on. The site itself is in
// lib/app.js. All requests that touch the party go to one Durable Object,
// which keeps the state in its own small database.

import { DurableObject } from 'cloudflare:workers';
import { createApp } from './lib/app.js';
import indexHtml from './public/index.html';
import appJs from './public/app.js';
import styleCss from './public/style.css';

const STATIC = {
  '/': [indexHtml, 'text/html'],
  '/app.js': [appJs, 'text/javascript'],
  '/style.css': [styleCss, 'text/css'],
};
const HEADERS = {
  'Cache-Control': 'no-cache',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Robots-Tag': 'noindex',
};

export class Party extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const { sql } = ctx.storage;
    sql.exec('CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS raw (url TEXT PRIMARY KEY, at INTEGER NOT NULL, body TEXT NOT NULL)');
    const written = new Map(); // key -> JSON already in the database

    const store = {
      // Each person's songs and the queue get their own row; the rest is "meta".
      load() {
        const state = {}, sources = new Map();
        for (const { key, value } of sql.exec('SELECT key, value FROM kv')) {
          written.set(key, value);
          if (key === 'meta') Object.assign(state, JSON.parse(value));
          else if (key === 'queue') state.queue = JSON.parse(value);
          else sources.set(key.slice(7), JSON.parse(value));
        }
        state.sources = (state.order || []).map((id) => sources.get(id)).filter(Boolean);
        delete state.order;
        return state;
      },
      save({ sources, queue, ...meta }) {
        const rows = new Map([['meta', { ...meta, order: sources.map((s) => s.id) }], ['queue', queue]]);
        for (const s of sources) rows.set(`source:${s.id}`, s);
        ctx.storage.transactionSync(() => {
          for (const [key, data] of rows) {
            const value = JSON.stringify(data);
            if (written.get(key) === value) continue;
            sql.exec('INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)', key, value);
            written.set(key, value);
          }
          for (const key of [...written.keys()]) {
            if (rows.has(key)) continue;
            sql.exec('DELETE FROM kv WHERE key = ?', key);
            written.delete(key);
          }
        });
      },
      rawGet: (url) => sql.exec('SELECT at, body FROM raw WHERE url = ?', url).toArray()[0] || null,
      rawPut(url, body) {
        if (body.length > 600_000) return; // rows are limited to 2 MB
        sql.exec('INSERT OR REPLACE INTO raw (url, at, body) VALUES (?, ?, ?)', url, Date.now(), body);
        sql.exec('DELETE FROM raw WHERE url NOT IN (SELECT url FROM raw ORDER BY at DESC LIMIT 200)');
      },
      scheduleFlush: (ms) => ctx.waitUntil(ctx.storage.setAlarm(Date.now() + ms)),
    };

    this.app = createApp({
      store,
      config: {
        clientId: env.SPOTIFY_CLIENT_ID,
        hostPassword: env.HOST_PASSWORD,
        publicUrl: env.PUBLIC_URL,
        apiBase: env.SPOTIFY_API_BASE, // these three: tests only
        embedBase: env.SPOTIFY_EMBED_BASE,
        accountsBase: env.SPOTIFY_ACCOUNTS_BASE,
      },
    });
  }

  async fetch(request) {
    const ip = request.headers.get('cf-connecting-ip') || 'unknown';
    return (await this.app.handle(request, { local: false, ip })) || new Response('Not found', { status: 404 });
  }

  alarm() { return this.app.background(); }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.protocol === 'http:' && env.PUBLIC_URL.startsWith('https://')) {
      return Response.redirect(env.PUBLIC_URL + url.pathname + url.search, 301);
    }
    const file = request.method === 'GET' && Object.hasOwn(STATIC, url.pathname) && STATIC[url.pathname];
    if (file) return new Response(file[0], { headers: { ...HEADERS, 'Content-Type': `${file[1]}; charset=utf-8` } });
    if (!/^\/(api\/|login$|callback$|healthz$)/.test(url.pathname)) return new Response('Not found', { status: 404 });
    return env.PARTY.get(env.PARTY.idFromName('main')).fetch(request);
  },
};
