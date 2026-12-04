const $ = (s) => document.querySelector(s);
let current = null;

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function refresh() {
  current = await api('GET', '/api/state');
  const { sources, host } = current;
  const total = sources.reduce((n, s) => n + (s.count ? s.weight : 0), 0);
  $('#empty').hidden = sources.length > 0;
  $('#sources').innerHTML = sources.map((s) => `
    <li data-id="${s.id}">
      <span class="who">${esc(s.name)}<small>${esc(s.label)} · ${s.count} songs</small></span>
      ${host
        ? `<label class="weight">×<input type="number" min="0" max="10" step="0.5" value="${s.weight}" aria-label="Weight for ${esc(s.name)}"></label>`
        : `<span>${s.weight}x</span>`}
      <span class="share">${total ? Math.round((s.weight / total) * 100) : 0}%</span>
      ${host ? `<button class="remove" title="Remove" aria-label="Remove ${esc(s.name)}">✕</button>` : ''}
    </li>`).join('');

  document.querySelectorAll('.host-only').forEach((el) => (el.hidden = !host));
  if (!host) return;
  const pl = current.playlist;
  $('#signed-out').hidden = !!current.user;
  $('#signed-in').hidden = !current.user;
  $('#user').textContent = current.user || '';
  $('#start').hidden = !!pl;
  $('#live').hidden = !pl;
  $('#start-hint').textContent = current.startLength
    ? `Makes a new playlist of ${current.startLength} songs: every song from everyone plays at least once, and higher weights get more plays (with repeats).`
    : 'Add some music first.';
  if (pl) {
    $('#live-info').innerHTML = `Live: <a href="${esc(pl.url)}" target="_blank" rel="noopener">${esc(pl.name)}</a>, ${pl.total} songs.`;
    $('#sync').hidden = !current.pending;
    $('#sync').textContent = `Mix in ${current.pending} waiting ${current.pending === 1 ? 'person' : 'people'}`;
  }
  $('#lan').innerHTML = current.lanUrls.length
    ? `Friends on the same Wi-Fi or hotspot can add music at: ${current.lanUrls.map((u) => `<b>${esc(u)}</b>`).join(' or ')}`
    : '';
  $('#history').hidden = !current.history.length;
  $('#history-list').innerHTML = current.history.map((h) =>
    `<li><a href="${esc(h.url)}" target="_blank" rel="noopener">${esc(h.name)}</a> <small class="hint">${h.total} songs, ${new Date(h.at).toLocaleDateString()}</small></li>`).join('');
}

function partyMsg(text, isError) {
  $('#party-msg').className = isError ? 'msg error' : 'msg';
  $('#party-msg').textContent = text;
}

async function busy(btn, fn) {
  btn.disabled = true;
  try { await fn(); } catch (err) { partyMsg(err.message, true); } finally { btn.disabled = false; refresh(); }
}

$('#add').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target, msg = $('#add-msg'), btn = f.querySelector('button');
  btn.disabled = true; msg.className = 'msg'; msg.textContent = 'Reading songs…';
  try {
    const s = await api('POST', '/api/sources', { name: f.querySelector('[name=name]').value, input: f.querySelector('[name=input]').value });
    msg.textContent = `Added ${s.count} songs from ${s.name}. ${s.note || ''}`;
    f.querySelector('[name=input]').value = '';
    await refresh();
  } catch (err) {
    msg.className = 'msg error'; msg.textContent = err.message;
  } finally { btn.disabled = false; }
});

$('#sources').addEventListener('change', async (e) => {
  if (e.target.type !== 'number') return;
  await api('PATCH', '/api/sources', { id: e.target.closest('li').dataset.id, weight: e.target.value });
  refresh();
});

$('#sources').addEventListener('click', async (e) => {
  if (!e.target.classList.contains('remove')) return;
  await api('DELETE', `/api/sources?id=${e.target.closest('li').dataset.id}`);
  refresh();
});

$('#start').addEventListener('submit', (e) => {
  e.preventDefault();
  busy(e.target.querySelector('button'), async () => {
    partyMsg('Building…');
    const r = await api('POST', '/api/start', { name: e.target.querySelector('[name=name]').value });
    partyMsg(`Done: ${r.added} songs. Open it in Spotify, hit shuffle, and go.`);
  });
});

$('#sync').addEventListener('click', (e) => busy(e.target, async () => {
  const r = await api('POST', '/api/sync');
  partyMsg(`Mixed in ${r.added} songs.`);
}));

$('#new-party').addEventListener('click', (e) => {
  if (!window.confirm('Clear everyone\'s music and start fresh? The current playlist stays in your Spotify.')) return;
  busy(e.target, async () => { await api('POST', '/api/new-party'); partyMsg(''); });
});

$('#logout').addEventListener('click', async () => { await api('POST', '/api/logout'); refresh(); });

refresh();
setInterval(refresh, 10000);
