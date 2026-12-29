# Listening Party

Friends add their Spotify music, the host sets a weight for each person (2 = twice the plays), and it builds one shuffled playlist in the host's Spotify account. Each party gets its own new playlist, and music added mid-trip is mixed in on the fly.

It runs in one of two ways, with the same code:

- **On Cloudflare at https://party.dumpling.haus** (free plan). Nothing has to stay running on your computer. See [Hosting on Cloudflare](#hosting-on-cloudflare-partydumplinghaus).
- **On your own computer** (or any always-on machine), and friends reach it by its IP address. That's the setup right below.

The playlist shows up in your Spotify app like any other, so you can download it for offline play.

## One-time setup (about 5 minutes)

1. Install [Node.js](https://nodejs.org) 18 or newer.
2. Go to the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard), sign in, and click **Create app**.
   - App name and description: anything.
   - Redirect URI: `http://127.0.0.1:8888/callback` (exactly this; Spotify doesn't accept `localhost`).
   - API: tick **Web API**.
3. Copy the app's **Client ID**. You don't need the client secret.
4. In this folder, copy `.env.example` to `.env`, paste the Client ID after `SPOTIFY_CLIENT_ID=`, and pick a `HOST_PASSWORD` (lets you manage the party from your phone). `.env` is git-ignored, so it never ends up on GitHub.

Spotify requires the app owner to have **Spotify Premium** for apps like this (Development Mode). Only the host signs in, so the 5-user limit doesn't matter.

## Running it

```
npm start
```

Open http://127.0.0.1:8888 **on the computer running it** and click **Sign in to Spotify** (use `127.0.0.1`, not `localhost`). You only do this once; it stays signed in. Spotify only allows this sign-in from the computer itself or from an `https://` address, so a plain `http://IP` address can't do it.

After that, from any device:

1. Open the site, tap **I'm the host** at the bottom, and enter your `HOST_PASSWORD`.
2. Everyone adds music: a playlist or album link, or pasted songs (see below). Albums always work, and get weighted just like playlists.
3. Set weights. 1 is normal, 2 is twice the plays, 0 leaves someone out.
4. **Start the party.** This creates a new private playlist. Open it in Spotify and turn on shuffle.
5. Anything added after that is mixed in at the current weights and added to the end of the playlist automatically.
6. Next trip: **Start a new party** clears the list. The old playlist stays in your Spotify.

Only the host (the computer itself, or anyone with the password) can change weights, remove people, unlock playlists, or build. Friends can only add.

## Letting friends reach it by IP

- **Same Wi-Fi or hotspot:** use the `Same network` address the terminal prints.
- **Over the internet:** in your router's settings, forward TCP port 8888 to this computer's local IP, then share `http://<your public IP>:8888` (search "what is my IP"). Some home and mobile connections don't give you a public IP (carrier-grade NAT); if forwarding doesn't work, that's usually why. A tunnel such as Tailscale Funnel or Cloudflare Tunnel avoids port forwarding and gives you an `https://` address.
- The site uses plain HTTP over the internet, so don't reuse an important password as `HOST_PASSWORD`.
- The computer has to stay on and running `npm start` while people add music.

## Friends' playlists: the Spotify catch

Friends share a playlist the normal way (⋯ → Share → Copy link) and paste it in. But since February 2026, Spotify only lets apps read the songs in playlists **you own or collaborate on**. The playlist plays fine in your Spotify app; it's only hidden from apps. Following it or saving it to your library doesn't change that.

**Automatic copy:** when the API refuses a friend's playlist, the site reads the song list from Spotify's public embed player page instead, so most friends' links just work. Know the tradeoffs:

- It only gets the **first 100 songs** of a playlist (the site says so when it hits that).
- It isn't an official API. Spotify's developer terms don't allow scraping, and the page can change and break this without warning. It doesn't use your Spotify login.

If that fails too, the site marks the link **waiting for access**. To unlock it (or to get all the songs of a long playlist), do either:

- **Copy it into your account.** Open their link in Spotify, ⋯ → **Add to other playlist** → **New playlist**. Then on the site pick that copy under **Use my copy**.
- **Become a collaborator.** The friend taps ⋯ → **Invite collaborators** on their playlist and sends you the link. Accept it, then press **Retry**.

Friends can also skip all this by pasting song links instead of a playlist link: in the Spotify desktop app, open the playlist, click a song, press Ctrl+A then Ctrl+C (Cmd on a Mac), and paste.

## How the mix works

This uses weighted sampling, not literal duplication of playlists.

- Each person's share of the playlist is their weight divided by the total weight.
- The playlist is long enough that **every song from everyone plays at least once**. People with a higher weight (or a short list) get repeats so their share holds.
- Each person's songs all play once before any repeat, the whole list is shuffled, and the same song never plays twice in a row.
- Songs added mid-trip are added as a new block with the same ratios, so the playlist keeps its overall balance even with Spotify's shuffle.

Example: Sam has 120 songs at weight 1, Ana 30 songs at weight 2. Ana's share is two thirds, Sam's one third. To fit all 120 of Sam's songs, the playlist is 360 songs, and Ana's 30 songs each play about 8 times.

Spotify caps a playlist at 10,000 songs; the app stops adding there.

## Hosting on Cloudflare (party.dumpling.haus)

The site runs as a Cloudflare Worker named `listening-party`, on the free Workers plan.

- **The page** (`public/`) is served as static files.
- **Everything else** (`/login`, `/callback`, `/api/...`) goes to `src/worker.js`, which hands each request to one Durable Object called `party`. That object keeps the party and the host's Spotify sign-in in its own storage, so nothing is lost between visits or deploys. It's the Cloudflare version of `data/party.json`.
- **The host** is whoever enters `HOST_PASSWORD`. Unlike the home-computer version, nobody counts as host just by where they connect from.
- **Settings** are in `wrangler.jsonc`. The two secrets are not in git.

### One-time setup

1. **Spotify app:** in the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard), open your app → **Edit settings** → add the Redirect URI `https://party.dumpling.haus/callback` and save. (Keep the `127.0.0.1` one if you also run it at home.)
2. **Create the Worker from GitHub:** in the Cloudflare dashboard, **Workers & Pages** → **Create** → **Import a repository** (connect GitHub if asked) → pick `listening-party`. Keep the project name `listening-party` (it has to match `wrangler.jsonc`) and the production branch `main`. Leave the build settings as they are (deploy command `npx wrangler deploy`, root `/`) and deploy. Cloudflare redeploys on every push to `main`.
3. **Secrets:** open the Worker → **Settings** → **Variables and Secrets** → add two, both of type **Secret**:
   - `SPOTIFY_CLIENT_ID`: your Spotify app's Client ID.
   - `HOST_PASSWORD`: a password for managing the party. Use a new one; it's only for this site.
4. **Domain:** `wrangler.jsonc` asks for `party.dumpling.haus` as a custom domain, so the deploy adds it and its DNS record by itself. Check under the Worker → **Settings** → **Domains & Routes**. If it isn't there, add it with **+ Add** → **Custom domain** → `party.dumpling.haus`. HTTPS is automatic.
5. Open https://party.dumpling.haus, tap **I'm the host**, enter the password, and **Sign in to Spotify**. It stays signed in after that.

To deploy from your own computer instead: `npm install`, `npx wrangler login`, then `npm run deploy`. To try the Cloudflare version locally, put the settings in a git-ignored `.dev.vars` file (same format as `.env`, with `REDIRECT_URI=http://127.0.0.1:8787/callback`) and run `npm run dev:cloudflare`.

### Troubleshooting

- **Logs:** Worker → **Observability** (or **Logs**) in the Cloudflare dashboard shows each request and the app's own lines: sign-ins, sources added (with song counts), parties started, songs added to the playlist, Spotify rate limits, and full errors. Logs are kept for a few days on the free plan. For a live view: `npx wrangler tail listening-party`.
- **Deploy history and build logs:** Worker → **Deployments**.
- **"missing its Spotify Client ID":** the `SPOTIFY_CLIENT_ID` secret isn't set (step 3).
- **Spotify says "INVALID_CLIENT: Invalid redirect URI":** the Spotify app doesn't list `https://party.dumpling.haus/callback` exactly (step 1).
- **Sign-in page says "Login failed or was cancelled":** the sign-in took over 15 minutes or was started twice. Start it again.
- **Start over completely:** sign out on the site and press **Start a new party**. Past playlists stay in Spotify.

### Known issues

- Friends' playlists that the Spotify API refuses are read from Spotify's public embed page instead (see above). Spotify may block that page for requests coming from Cloudflare's servers, in which case those links show **waiting for access** and need the copy or collaborator steps. Albums and pasted songs aren't affected.
- The free plan allows 100,000 requests a day. Each open copy of the page checks for updates every 10 seconds (about 8,600 a day), so a carload of phones is fine.
- There is one party at a time for the whole site, as in the home version.

## Development

```
npm test
```

The app needs no npm packages to run at home; `wrangler` (a dev dependency) is only for Cloudflare. Where things are:

- `lib/app.js`: all the app logic and Spotify calls, written so it runs both in Node and on Cloudflare.
- `lib/mix.js`: the mixing logic.
- `server.js`: the home-computer web server. Party state (including your Spotify sign-in) is saved in `data/party.json`, which is git-ignored.
- `src/worker.js` and `wrangler.jsonc`: the Cloudflare version.
- `public/`: the page.
- `test/`: `mix.test.js` for the mixing, `app.test.js` for sign-in, host password and building a playlist against a fake Spotify.
