const test = require('node:test');
const assert = require('node:assert');
const { allocate, coverLength, mix } = require('../lib/mix');

const songs = (prefix, n) => Array.from({ length: n }, (_, i) => `spotify:track:${prefix}${i}`);

test('allocate splits by weight and sums to total', () => {
  const s = [
    { id: 'a', weight: 2, tracks: songs('a', 100) },
    { id: 'b', weight: 1, tracks: songs('b', 100) },
  ];
  const c = allocate(s, 90);
  assert.equal(c.get('a'), 60);
  assert.equal(c.get('b'), 30);
  const odd = allocate(s, 100);
  assert.equal(odd.get('a') + odd.get('b'), 100);
});

test('zero weight and empty sources get nothing', () => {
  const s = [
    { id: 'a', weight: 0, tracks: songs('a', 10) },
    { id: 'b', weight: 1, tracks: [] },
    { id: 'c', weight: 1, tracks: songs('c', 10) },
  ];
  const c = allocate(s, 10);
  assert.deepEqual([c.get('a'), c.get('b'), c.get('c')], [0, 0, 10]);
});

test('coverLength plays every song at least once and keeps the ratio', () => {
  const s = [
    { id: 'a', weight: 2, tracks: songs('a', 40) },
    { id: 'b', weight: 1, tracks: songs('b', 50) },
  ];
  // b needs 50 songs at a 1/3 share -> 150 total, a gets 100 (repeats)
  assert.equal(coverLength(s), 150);
  const { tracks, counts } = mix(s, coverLength(s));
  assert.equal(counts.get('a'), 100);
  assert.equal(counts.get('b'), 50);
  for (const t of [...s[0].tracks, ...s[1].tracks]) assert.ok(tracks.includes(t), t);
});

test('coverLength for a newly added source only', () => {
  const s = [
    { id: 'a', weight: 1, tracks: songs('a', 100) },
    { id: 'b', weight: 1, tracks: songs('b', 10) },
  ];
  assert.equal(coverLength(s, [s[1]]), 20);
  assert.equal(coverLength(s), 200);
});

test('coverLength handles uneven weights without falling short', () => {
  const s = [
    { id: 'a', weight: 1.5, tracks: songs('a', 7) },
    { id: 'b', weight: 1, tracks: songs('b', 3) },
    { id: 'c', weight: 0.5, tracks: songs('c', 11) },
  ];
  const n = coverLength(s);
  const c = allocate(s, n);
  for (const x of s) assert.ok(c.get(x.id) >= x.tracks.length, x.id);
});

test('mix repeats a small playlist when asked for more, without back-to-back repeats', () => {
  const s = [
    { id: 'a', weight: 1, tracks: songs('a', 3) },
    { id: 'b', weight: 1, tracks: songs('b', 30) },
  ];
  const { tracks, counts } = mix(s, 40);
  assert.equal(tracks.length, 40);
  assert.equal(counts.get('a'), 20);
  for (let i = 1; i < tracks.length; i++) assert.notEqual(tracks[i], tracks[i - 1]);
});
