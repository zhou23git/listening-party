# Listening Party

Friends add their Spotify music, the host sets a weight for each person (2 = twice the plays), and it builds one shuffled playlist in the host's Spotify account. Each party gets its own new playlist, and music added mid-trip is mixed in on the fly.

It runs on your own computer. Friends on the same Wi-Fi or phone hotspot can open it from their phones to add music.

## One-time setup (about 5 minutes)

1. Install [Node.js](https://nodejs.org) 18 or newer.
2. Go to the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard), sign in, and click **Create app**.
   - App name and description: anything.
   - Redirect URI: `http://127.0.0.1:8888/callback` (exactly this; Spotify doesn't accept `localhost`).
   - API: tick **Web API**.
3. Copy the app's **Client ID**. You don't need the client secret.
4. In this folder, copy `.env.example` to `.env` and paste the Client ID after `SPOTIFY_CLIENT_ID=`. `.env` is git-ignored, so it never ends up on GitHub.

Spotify requires the app owner to have **Spotify Premium** for apps like this (Development Mode). Only the host signs in, so the 5-user limit doesn't matter.

## Running it

```
npm start
```

Open http://127.0.0.1:8888 on the same computer (use `127.0.0.1`, not `localhost`, or sign-in will fail). The terminal also prints a `http://192.168…:8888` address for friends.

1. **Sign in to Spotify** on the host card.
2. Everyone adds music: a playlist link, or pasted songs (see below).
3. Set weights. 1 is normal, 2 is twice the plays, 0 leaves someone out.
4. **Start the party.** This creates a new private playlist. Open it in Spotify and turn on shuffle.
5. Anything added after that is mixed in at the current weights and added to the end of the playlist automatically.
6. Next trip: **Start a new party** clears the list. The old playlist stays in your Spotify.

Only the host's computer can change weights, remove people, or build. Friends can only add.

## Friends' playlists: the Spotify catch

Since February 2026, Spotify only lets apps read the songs in playlists **you own or collaborate on**. A link to your own playlist works directly. For a friend's playlist, either:

- **Paste songs instead of the link.** Open the playlist in the Spotify desktop app, click one song, press Ctrl+A then Ctrl+C (Cmd on a Mac), and paste into the box. Song links of any kind work (`open.spotify.com/track/…` or `spotify:track:…`).
- Have the friend add you as a collaborator on their playlist, then their link works.
- Or save a copy of their playlist into your own account in Spotify, and use that link.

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

No npm packages are needed. `lib/mix.js` has the mixing logic, `server.js` the Spotify calls and web server, `public/` the page. Party state (including your Spotify sign-in) is saved in `data/party.json`, which is git-ignored.
