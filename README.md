# Listening Party

Friends add their Spotify music, the host sets a weight for each person (2 = twice the plays), and it builds one shuffled playlist in the host's Spotify account. Each party gets its own new playlist, and music added mid-trip is mixed in on the fly.

It lives at **https://party.dumpling.haus**, on Cloudflare's free plan, so no computer has to stay on. You can also run it on your own computer. The playlist shows up in your Spotify app like any other, so you can download it for offline play.

## The hosted site

- **Code:** `worker.mjs` runs `lib/app.js` on Cloudflare. Settings are in `wrangler.jsonc`.
- **Data:** one Durable Object (class `Party`, name `main`) with its own database. Table `kv` holds the party, the queue of songs still to add, and the Spotify sign-in. Table `raw` holds the last 200 Spotify embed pages with URL and fetch time.
- **Secrets:** `HOST_PASSWORD` is a secret on the Worker, never in this repo. Changing it signs out every host device.
- **Spotify:** the host pastes the Spotify app's Client ID into the site. The Spotify app needs the redirect URI `https://party.dumpling.haus/callback`.
- **Deploy:** `npx wrangler deploy` with a Cloudflare sign-in. First time only: `npx wrangler secret put HOST_PASSWORD`.
- **Logs:** Cloudflare dashboard → Workers → `listening-party` → Logs. Each line is JSON with `time` and `event`.
- **Check it:** https://party.dumpling.haus/healthz says whether the password is set, Spotify is signed in, and friends' playlists can be read (`friendsPlaylists.ok`).

### If something breaks

| What you see | Why | Fix |
| --- | --- | --- |
| Asked to sign in to Spotify again | Spotify ends every sign-in after 6 months | Sign in again. Queued songs then get added. |
| `friendsPlaylists.ok` is false, or friends' links say "waiting for access" | Spotify changed or blocked its embed page (`embed_read` in the logs) | See "Friends' playlists" below. The parser is `parseEmbed` in `lib/app.js`. |
| "Still adding N more" doesn't go down | Spotify errors or rate limits (`flush_failed` in the logs). It retries 8 times, waiting longer each time | Press **Finish adding songs now**. Only the missing songs are sent. |
| Spotify says "INVALID_CLIENT: Invalid redirect URI" | The redirect URI is missing from the Spotify app | Add it exactly as above. |

Songs go out 100 at a time and at most about 40 Spotify calls are made per request, because the free plan allows 50. Big parties finish in the background within seconds.

# Running it on your own computer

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

## Development

```
npm test
```

No npm packages are needed. `lib/mix.js` has the mixing logic, `lib/app.js` the Spotify calls and party rules, `server.js` (own computer) and `worker.mjs` (Cloudflare) run it, and `public/` is the page. Tests use a fake Spotify (`test/fake-spotify.js`). On your own computer, party state (including your Spotify sign-in) is saved in `data/party.json`, which is git-ignored.
