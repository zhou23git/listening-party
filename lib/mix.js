// Pure mixing logic: no Spotify calls here, so it can be unit tested.
//
// Approach: weighted sampling, not literal duplication of whole playlists.
// Each source gets a share of the final playlist proportional to its weight.
// Every song in a source plays once before any of its songs repeat, and the
// final list is shuffled so sources are interleaved.

function shuffle(arr, rand = Math.random) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Split `total` slots across sources by weight (largest-remainder method),
// so the counts always add up to exactly `total`.
function allocate(sources, total) {
  const active = sources.filter((s) => s.weight > 0 && s.tracks.length > 0);
  const weightSum = active.reduce((n, s) => n + s.weight, 0);
  const counts = new Map(sources.map((s) => [s.id, 0]));
  if (!weightSum || total <= 0) return counts;

  const raw = active.map((s) => ({ id: s.id, exact: (total * s.weight) / weightSum }));
  let used = 0;
  for (const r of raw) {
    const c = Math.floor(r.exact);
    counts.set(r.id, c);
    used += c;
  }
  raw.sort((a, b) => (b.exact % 1) - (a.exact % 1));
  for (let i = 0; used < total; i++, used++) {
    const id = raw[i % raw.length].id;
    counts.set(id, counts.get(id) + 1);
  }
  return counts;
}

// The shortest mix that plays every song from every source in `mustCover`
// at least once while keeping the weight ratios. Sources whose share is
// bigger than their playlist repeat songs to keep their ratio.
function coverLength(sources, mustCover = sources) {
  const active = sources.filter((s) => s.weight > 0 && s.tracks.length > 0);
  const weightSum = active.reduce((n, s) => n + s.weight, 0);
  const targets = mustCover.filter((s) => s.weight > 0 && s.tracks.length > 0);
  if (!weightSum || !targets.length) return 0;
  return Math.ceil(Math.max(...targets.map((s) => (s.tracks.length * weightSum) / s.weight)) - 1e-9);
}

// Avoid the same song twice in a row after shuffling (matters when a
// small playlist had to repeat, or two friends share a song).
function spreadRepeats(list, rand = Math.random) {
  const a = list.slice();
  for (let i = 1; i < a.length; i++) {
    if (a[i] !== a[i - 1]) continue;
    for (let tries = 0; tries < 20; tries++) {
      const j = Math.floor(rand() * a.length);
      if (a[j] !== a[i - 1] && a[j] !== a[i + 1] && (j === 0 || a[j - 1] !== a[i]) && (j === a.length - 1 || a[j + 1] !== a[i])) {
        [a[i], a[j]] = [a[j], a[i]];
        break;
      }
    }
  }
  return a;
}

function mix(sources, total, rand = Math.random) {
  const counts = allocate(sources, total);
  const out = [];
  for (const s of sources) {
    const want = counts.get(s.id) || 0;
    let pool = [];
    while (pool.length < want) pool = pool.concat(shuffle(s.tracks, rand));
    out.push(...pool.slice(0, want));
  }
  return { tracks: spreadRepeats(shuffle(out, rand), rand), counts };
}

module.exports = { shuffle, allocate, coverLength, mix };
