// Listening Party on Cloudflare Workers.
//
// - Files in public/ are served by Workers Static Assets (see wrangler.jsonc).
// - Everything else (/login, /callback, /api/*) comes here and is passed to
//   one Durable Object, "party", which holds the party and the host's Spotify
//   sign-in in its own storage. One object means every request sees the same
//   state, one at a time, like the single Node server did.
// - The host is whoever entered HOST_PASSWORD. There is no "local" host here.

import { DurableObject } from 'cloudflare:workers';
import { createApp } from '../lib/app.js';

export class Party extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.app = createApp({
      env,
      storage: {
        load: () => ctx.storage.get('state'),
        save: (state) => ctx.storage.put('state', state),
      },
    });
  }

  async fetch(request) {
    const res = await this.app.handle(request);
    return res || Response.json({ error: 'Not found' }, { status: 404 });
  }
}

export default {
  async fetch(request, env) {
    const stub = env.PARTY.get(env.PARTY.idFromName('party'));
    return stub.fetch(request);
  },
};
