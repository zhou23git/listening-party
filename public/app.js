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
  const locked = sources.filter((s) => s.locked).length;
  $('#empty').hidden = sources.length > 0;
  // Don't redraw the list while the host is using a control in it.
  if (!document.activeElement?.closest?.('#sources')) {
    $('#sources').innerHTML = sources.map((s) => `
    <li data-id="${s.id}" class="${s.locked ? 'locked' : ''}">
      <span class="who">${esc(s.name)}<small>${esc(s.label || 'playlist')} · ${s.locked ? '🔒 waiting for access' : `${s.count} songs${s.capped ? ' (the first ones only)' : ''}`}</small>
        ${host && s.locked ? `<span class="unlock">
          <button type="button" class="retry small">Retry</button>
          <select class="copy" aria-label="Use my copy of ${esc(s.name)}'s playlist"><option value="">Use my copy…</option></select>
          ${s.link ? `<a href="${esc(s.link)}" target="_blank" rel="noopener">open link</a>` : ''}
        </span>` : ''}
      </span>
      ${host
        ? `<label class="weight">×<input type="number" min="0" max="10" step="0.5" value="${s.weight}" aria-label="Weight for ${esc(s.name)}"></label>`
        : `<span>${s.weight}x</span>`}
      <span class="share">${total && s.count ? Math.round((s.weight / total) * 100) : 0}%</span>
      ${host ? `<button class="remove" title="Remove" aria-label="Remove ${esc(s.name)}">✕</button>` : ''}
    </li>`).join('');
  }

  $('#host-link').hidden = !current.needsPassword || !$('#host-login').hidden;
  if (host) $('#host-login').hidden = true;
  $('#unlock-help').hidden = !host || !sources.some((s) => s.locked);
  document.querySelectorAll('.host-only').forEach((el) => (el.hidden = !host));
  if (!host) return;
  const pl = current.playlist;
  $('#client-id').hidden = !current.needsClientId;
  $('#redirect-uri').textContent = current.redirectUri;
  $('#signed-out').hidden = !!current.user || current.needsClientId;
  $('#signed-out a').hidden = !current.canSignIn;
  $('#signed-out p').textContent = current.canSignIn
    ? 'Sign in with the Spotify account that should own the playlist.'
    : 'Spotify sign-in has to happen once on the computer running this site: open http://127.0.0.1 there (see README). It stays signed in after that.';
  $('#signed-in').hidden = !current.user;
  $('#user').textContent = current.user || '';
  $('#start').hidden = !!pl;
  $('#live').hidden = !pl;
  $('#start-hint').textContent = current.startLength
    ? `Makes a new playlist of ${current.startLength} songs: every song from everyone plays at least once, and higher weights get more plays (with repeats).`
    : 'Add some music first.';
  if (locked && !pl) $('#start-hint').textContent += ` ${locked} locked playlist${locked > 1 ? 's' : ''} will join once unlocked.`;
  if (pl) {
    $('#live-info').innerHTML = `Live: <a href="${esc(pl.url)}" target="_blank" rel="noopener">${esc(pl.name)}</a>, ${pl.total} songs.`;
    if (current.queued) $('#live-info').append(` Still adding ${current.queued} more.`);
    $('#sync').hidden = !current.pending && !current.queued;
    $('#sync').textContent = current.pending
      ? `Mix in ${current.pending} waiting ${current.pending === 1 ? 'person' : 'people'}`
      : 'Finish adding songs now';
  }
  $('#share').innerHTML = current.shareUrls.length
    ? `Friends can add music at ${current.shareUrls.map((u) => `<b>${esc(u)}</b>`).join(' or ')}`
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
    msg.textContent = s.locked ? `Saved ${s.name}'s playlist. ${s.note}` : `Added ${s.count} songs from ${s.name}.${s.capped ? ' If the playlist is longer than that, only its first songs could be read.' : ''} ${s.note || ''}`;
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
    if (r.problem) partyMsg(`Playlist created, but adding songs hit a snag: ${r.problem} It will keep trying.`, true);
    else partyMsg(r.queued
      ? `Playlist created. ${r.added - r.queued} songs are in and the other ${r.queued} are being added now.`
      : `Done: ${r.added} songs. Open it in Spotify, hit shuffle, and go.`);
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

$('#client-id').addEventListener('submit', (e) => {
  e.preventDefault();
  busy(e.target.querySelector('button'), async () => {
    await api('POST', '/api/client-id', { clientId: e.target.querySelector('input').value });
    partyMsg('');
  });
});

let myPlaylists = null;
$('#sources').addEventListener('focusin', async (e) => {
  if (!e.target.classList.contains('copy') || e.target.options.length > 1) return;
  try {
    myPlaylists = myPlaylists || await api('GET', '/api/my-playlists');
    for (const p of myPlaylists) e.target.add(new Option(p.name, p.id));
  } catch (err) { partyMsg(err.message, true); }
});

async function unlock(li, copyId) {
  const msg = $('#add-msg');
  try {
    const s = await api('POST', '/api/retry', { id: li.dataset.id, copyId });
    msg.className = 'msg'; msg.textContent = `Unlocked ${s.name}: ${s.count} songs. ${s.note || ''}`;
  } catch (err) {
    msg.className = 'msg error'; msg.textContent = err.message;
  }
  document.activeElement?.blur();
  myPlaylists = null;
  refresh();
}

$('#sources').addEventListener('click', (e) => {
  if (e.target.classList.contains('retry')) unlock(e.target.closest('li'));
});
$('#sources').addEventListener('change', (e) => {
  if (e.target.classList.contains('copy') && e.target.value) unlock(e.target.closest('li'), e.target.value);
});

$('#host-link').addEventListener('click', () => {
  $('#host-login').hidden = false; $('#host-link').hidden = true;
  $('#host-form [name=password]').focus();
});
$('#host-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('POST', '/api/host-login', { password: e.target.querySelector('[name=password]').value });
    e.target.reset(); $('#host-msg').textContent = '';
    refresh();
  } catch (err) { $('#host-msg').className = 'msg error'; $('#host-msg').textContent = err.message; }
});

$('#logout').addEventListener('click', async () => { await api('POST', '/api/logout'); refresh(); });

const quietRefresh = () => { if (!document.hidden) refresh().catch(() => {}); };
quietRefresh();
setInterval(quietRefresh, 15000);
document.addEventListener('visibilitychange', quietRefresh);
