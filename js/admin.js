// Admin page (admin.html): overview, all online games (void / abort / delete / new token), rating ladders, accounts, site settings.
// Accounts in ADMIN_USERS only; the web app (api/admin.php) and the bot service (/api/games/admin/*) each check that.
import { icon, hydrateIcons } from './icons.js';
import { esc, endText } from './util.js';
import { confirmDialog, alertDialog } from './dialog.js';

const API = new URL('../api/', import.meta.url);
const ROOT = new URL('../', import.meta.url);

async function req(path, { method = 'GET', body } = {}) {
  const res = await fetch(new URL(path, API), {
    method,
    credentials: 'same-origin',
    headers: { 'X-Requested-With': 'chess', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) {
    const e = new Error(data?.message || data?.error || `Request failed (${res.status})`);
    e.status = res.status;
    throw e;
  }
  return data;
}
const php = (a, opts) => req(`admin.php?a=${a}`, opts);
const bot = (path, opts) => req(`games/admin/${path}`, opts);
const fail = (e) => alertDialog(e.message);

const fmtDate = (ms) => (ms ? new Date(ms).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '—');
const fmtDay = (ms) => (ms ? new Date(ms).toLocaleDateString([], { dateStyle: 'medium' }) : '—');
const fmtMs = (ms) => (ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`);
const btn = (act, name, title, extra = '', label = '') => `<button type="button" class="icon-btn${act === 'delete' ? ' danger' : ''}" data-act="${act}" title="${esc(title)}" aria-label="${esc(title)}" ${extra}>${icon(name)}${label}</button>`;
const badge = (text, cls = '') => `<span class="badge ${cls}">${esc(text)}</span>`;

// ---------- tabs ----------
const loaded = new Set();
const loaders = {};
function showTab(name) {
  $('.admin-tabs [role=tab]').each((_, t) => t.setAttribute('aria-selected', t.dataset.tab === name));
  $('.admin-pane').each((_, p) => { p.hidden = p.dataset.pane !== name; });
  if (!loaded.has(name)) {
    loaded.add(name);
    loaders[name]?.();
  } else if (tables[name]) tables[name].columns.adjust();
  history.replaceState(null, '', `#${name}`);
}
$('.admin-tabs').on('click', '[role=tab]', (e) => showTab(e.currentTarget.dataset.tab));

const tables = {};

// ---------- overview ----------
loaders.overview = async () => {
  try {
    const o = await bot('overview');
    const g = o.games;
    const card = (n, label) => `<div class="ov-card"><b>${esc(n)}</b><span>${esc(label)}</span></div>`;
    $('#ov-cards').html([
      card(g.total, 'games'), card(g.ongoing, 'ongoing'), card(o.live, 'live now (both connected)'), card(g.day, 'created today'),
      card(g.week, 'created this week'), card(g.finished, 'finished'), card(g.aborted, 'aborted'), card(g.voided, 'voided'),
      card(g.stockfish, 'vs Stockfish'), card(g.mcp, 'used via MCP'), card(o.rated_players.overall, 'rated players'),
    ].join(''));
    const pool = (p, label) => (p ? card(`${p.running}/${p.max_procs}`, `${label}: busy, ${p.queued} queued (depth ${p.max_depth}, ${p.max_ms} ms)`) : card('off', label));
    $('#ov-engines').html(pool(o.engines, 'Game engines') + pool(o.analysis, 'Analysis engines'));
    const c = o.config;
    const rows = [
      ['Default move time', fmtMs(c.default_move_time_ms)], ['Games per IP per hour', c.create_per_hour], ['Proxy hops', c.proxy_hops],
      ['Long-poll', fmtMs(c.wait_ms)], ['MCP endpoint', c.mcp ? 'on' : 'off (no MCP_TOKEN)'], ['MCP library key', c.mcp_library_key ? 'set' : 'not set'],
      ['Elo', `start ${c.elo.start}, K ${c.elo.k}`], ['Games in memory', o.in_memory], ['Uptime', `${Math.floor(o.uptime_s / 3600)} h ${Math.floor(o.uptime_s / 60) % 60} min`],
    ];
    $('#ov-config').html(rows.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join(''));
  } catch (e) {
    $('#ov-cards').html(`<p class="error">${esc(e.message)}</p>`);
  }
};

// ---------- games ----------
function sideHtml(s) {
  const name = s.engine ? (s.engine.browser ? (s.name || 'Stockfish (browser)') : `Stockfish ${s.engine.level}`) : s.name || s.user || 'Guest';
  const acct = s.user ? `<a href="${ROOT}?player=${encodeURIComponent(s.user)}" target="_blank" rel="noopener" class="acct">@${esc(s.user)}</a>` : '';
  const d = s.delta == null ? '' : `<span class="delta ${s.delta >= 0 ? 'up' : 'down'}">${s.delta >= 0 ? '+' : ''}${s.delta.toFixed(1)}</span>`;
  return `<span class="side">${esc(name)} ${name !== s.user ? acct : ''}${d}</span>`;
}

function flagsHtml(r) {
  const f = [];
  if (r.voided) f.push(badge('voided', 'warn'));
  f.push(r.rated && !r.assisted && !r.custom_start ? badge('rated', 'ok') : badge('casual'));
  if (r.assisted) f.push(badge('assisted'));
  if (r.custom_start) f.push(badge('custom start'));
  if (r.mcp || r.agent) f.push(badge('MCP'));
  return f.join(' ');
}

function resultHtml(r) {
  if (r.status === 'ongoing') {
    const c = r.connected;
    return `${badge('ongoing', 'live')} <span class="muted">${c ? `${c.white ? '●' : '○'}${c.black ? '●' : '○'}` : ''}</span>`;
  }
  return `<b>${esc(r.result === '*' ? '—' : r.result.replace('1/2-1/2', '½-½'))}</b> <span class="muted">${esc(endText(r.status, r.reason))}</span>`;
}

function gameActions(r) {
  const b = [btn(r.voided ? 'unvoid' : 'void', r.voided ? 'undo-2' : 'ban', r.voided ? 'Restore: count it again' : 'Void: keep it, but drop it from ratings and stats')];
  if (r.status === 'ongoing') {
    b.push(btn('token', 'key-round', 'New token for White', 'data-side="white"', 'W'), btn('token', 'key-round', 'New token for Black', 'data-side="black"', 'B'));
    b.push(btn('abort', 'x', 'Abort (no result)'));
  } else b.push(btn('delete', 'trash-2', 'Delete for good'));
  return `<div class="acts">${b.join('')}</div>`;
}

const GAME_ORDER = ['created', 'last', null, null, null, 'ply', null, null];
loaders.games = () => {
  tables.games = new DataTable('#games-table', {
    serverSide: true,
    processing: true,
    pageLength: 50,
    lengthMenu: [25, 50, 100, 250, 500],
    order: [[0, 'desc']],
    searchDelay: 350,
    language: { search: 'Search id / name / account:' },
    rowId: 'game_id',
    ajax: (d, callback) => {
      const o = d.order?.[0];
      const q = new URLSearchParams({
        draw: d.draw, start: d.start, length: d.length, search: d.search?.value || '',
        status: $('#g-status').val(), user: $('#g-user').val().trim(),
        order: (o && GAME_ORDER[o.column]) || 'created', dir: o?.dir || 'desc',
      });
      bot(`games?${q}`).then(callback, (e) => {
        callback({ draw: d.draw, recordsTotal: 0, recordsFiltered: 0, data: [] });
        fail(e);
      });
    },
    columns: [
      { title: 'Game', data: 'game_id', render: (id, t, r) => `<a href="${ROOT}?game=${id}" target="_blank" rel="noopener" class="mono">${id}</a><br><span class="muted">${fmtDate(r.created_at)}</span>` },
      { title: 'Last move', data: 'last_move_at', render: (v) => `<span class="muted">${fmtDate(v)}</span>` },
      { title: 'White', data: 'white', orderable: false, render: sideHtml },
      { title: 'Black', data: 'black', orderable: false, render: sideHtml },
      { title: 'Result', data: null, orderable: false, render: (v, t, r) => resultHtml(r) },
      { title: 'Moves', data: 'ply', className: 'dt-right', render: (p) => Math.ceil(p / 2) },
      { title: 'Flags', data: null, orderable: false, render: (v, t, r) => `${flagsHtml(r)}<br><span class="muted">${r.clock ? `${r.clock.initial_ms / 60000}+${r.clock.increment_ms / 1000}` : `${fmtMs(r.move_time_ms)}/move`}${r.creator ? ` · by @${esc(r.creator)}` : ''}</span>` },
      { title: '', data: null, orderable: false, className: 'dt-right', render: (v, t, r) => gameActions(r) },
    ],
    createdRow: (row, r) => row.classList.toggle('voided', r.voided),
  });
};
const reloadGames = () => tables.games?.ajax.reload(null, false);
$('#g-status').on('change', reloadGames);
$('#g-user').on('input', debounce(reloadGames, 350));
$('#g-reload').on('click', reloadGames);

/** Games tab filtered to one account. */
function gamesOf(user) {
  $('#g-user').val(user);
  $('#g-status').val('all');
  showTab('games');
  reloadGames();
}

$('#games-table').on('click', 'button[data-act]', async (e) => {
  const b = e.currentTarget;
  const id = b.closest('tr').id;
  const act = b.dataset.act;
  try {
    if (act === 'void' || act === 'unvoid') {
      await bot(`games/${id}/void`, { method: 'POST', body: { voided: act === 'void' } });
    } else if (act === 'abort') {
      if (!(await confirmDialog(`Abort game ${id}? It ends with no result for both players.`, { ok: 'Abort game' }))) return;
      await bot(`games/${id}/abort`, { method: 'POST', body: {} });
    } else if (act === 'delete') {
      if (!(await confirmDialog(`Delete game ${id} for good? It can't be restored, and ratings are recomputed without it. Voiding keeps it on record instead.`, { ok: 'Delete' }))) return;
      await bot(`games/${id}`, { method: 'DELETE' });
    } else if (act === 'token') {
      const side = b.dataset.side;
      if (!(await confirmDialog(`Issue a new token for ${side} in ${id}? The current ${side} token stops working.`, { ok: 'New token' }))) return;
      const s = await bot(`games/${id}/token`, { method: 'POST', body: { side } });
      $('#token-text').val(s.token);
      $('#token-link').attr('href', `${ROOT}?game=${id}#token=${encodeURIComponent(s.token)}`);
      document.getElementById('token-modal').showModal();
    }
    reloadGames();
    loaded.delete('ratings'); // ladders may have changed
    loaded.delete('users');
    loaded.delete('overview');
  } catch (err) {
    fail(err);
  }
});
$('#token-close').on('click', () => document.getElementById('token-modal').close());

// ---------- ratings ----------
let ladders = null;
function fillRatings() {
  const t = tables.ratings;
  t.clear().rows.add(ladders[$('#r-kind').val()]).draw();
}
loaders.ratings = async () => {
  try {
    ladders = await bot('ratings');
  } catch (e) {
    return fail(e);
  }
  if (!tables.ratings) {
    tables.ratings = new DataTable('#ratings-table', {
      data: [],
      pageLength: 50,
      order: [[0, 'asc']],
      columns: [
        { title: '#', data: 'rank', className: 'dt-right' },
        { title: 'Player', data: 'user', render: (u) => `<a href="${ROOT}?player=${encodeURIComponent(u)}" target="_blank" rel="noopener">${esc(u)}</a>` },
        { title: 'Rating', data: 'rating', className: 'dt-right', render: (v) => `<b>${v}</b>` },
        { title: 'Peak', data: 'peak', className: 'dt-right' },
        { title: 'Games', data: 'games', className: 'dt-right' },
        { title: 'W', data: 'wins', className: 'dt-right' },
        { title: 'D', data: 'draws', className: 'dt-right' },
        { title: 'L', data: 'losses', className: 'dt-right' },
        { title: 'Score', data: null, className: 'dt-right', render: (v, t, r) => `${Math.round(((r.wins + r.draws / 2) / r.games) * 100)}%` },
        { title: '', data: 'user', orderable: false, className: 'dt-right', render: (u) => `<div class="acts">${btn('games', 'history', `Games of ${u}`, `data-user="${esc(u)}"`)}</div>` },
      ],
    });
  }
  fillRatings();
};
$('#r-kind').on('change', () => ladders && fillRatings());
$('#ratings-table').on('click', 'button[data-act=games]', (e) => gamesOf(e.currentTarget.dataset.user));

// ---------- users ----------
let me = null;
loaders.users = async () => {
  let users, players;
  try {
    [{ users }, { players }] = await Promise.all([php('users'), bot('players')]);
  } catch (e) {
    return fail(e);
  }
  const byName = new Map(players.map((p) => [p.user.toLowerCase(), p]));
  const rows = users.map((u) => ({ ...u, online: byName.get(u.username.toLowerCase()) || null }));
  const known = new Set(users.map((u) => u.username.toLowerCase()));
  // Usernames still on games but without an account (deleted accounts).
  for (const p of players) if (!known.has(p.user.toLowerCase())) rows.push({ id: null, username: p.user, online: p, created_at: null, saved_games: 0, api_key: false, avatar: 0 });
  if (!tables.users) {
    tables.users = new DataTable('#users-table', {
      data: [],
      pageLength: 50,
      order: [[1, 'desc']],
      columns: [
        { title: 'Account', data: 'username', render: (u, t, r) => (t !== 'display' ? u : `<a href="${ROOT}?player=${encodeURIComponent(u)}" target="_blank" rel="noopener">${esc(u)}</a>${r.admin ? ` ${badge('admin', 'ok')}` : ''}${r.id === null ? ` ${badge('no account', 'warn')}` : ''}`) },
        { title: 'Joined', data: 'created_at', render: (v, t) => (t === 'display' ? fmtDay(v && v * 1000) : v ?? 0) },
        { title: 'Rating', data: (r) => r.online?.ratings?.overall?.rating ?? null, className: 'dt-right', render: (v, t) => (t === 'display' ? v ?? '—' : v ?? 0) },
        { title: 'Online games', data: (r) => r.online?.finished ?? 0, className: 'dt-right', render: (v, t, r) => (t === 'display' ? `${v}${r.online?.ongoing ? ` <span class="muted">+${r.online.ongoing} on</span>` : ''}` : v) },
        { title: 'Created', data: (r) => r.online?.created ?? 0, className: 'dt-right' },
        { title: 'Last played', data: (r) => r.online?.last ?? null, render: (v, t) => (t === 'display' ? fmtDay(v) : v ?? 0) },
        { title: 'Saved', data: 'saved_games', className: 'dt-right' },
        { title: 'Key', data: 'api_key', render: (v, t) => (t === 'display' ? (v ? icon('key-round') : '') : +v) },
        { title: '', data: null, orderable: false, className: 'dt-right', render: (v, t, r) => userActions(r) },
      ],
    });
  }
  tables.users.clear().rows.add(rows).draw();
};

function userActions(r) {
  const b = [btn('games', 'history', 'Their games')];
  if (r.id !== null) {
    b.push(btn('password', 'key-round', 'Set a new password'));
    if (r.api_key) b.push(btn('apikey', 'ban', 'Revoke API key'));
    if (r.avatar) b.push(btn('avatar', 'image-off', 'Remove picture'));
    if (r.username.toLowerCase() !== me) b.push(btn('logout', 'log-out', 'Log out everywhere'), btn('delete', 'user-x', 'Delete account'));
  }
  return `<div class="acts">${b.join('')}</div>`;
}

let pwTarget = null;
$('#users-table').on('click', 'button[data-act]', async (e) => {
  const r = tables.users.row(e.currentTarget.closest('tr')).data();
  const act = e.currentTarget.dataset.act;
  try {
    if (act === 'games') return gamesOf(r.username);
    if (act === 'password') {
      pwTarget = r;
      $('#pw-user').text(r.username);
      $('#pw-input').val('');
      $('#pw-error').text('');
      document.getElementById('pw-modal').showModal();
      return;
    }
    const ask = {
      apikey: `Revoke ${r.username}'s API key? Agents using it lose access to their saved games.`,
      avatar: `Remove ${r.username}'s picture?`,
      logout: `Log ${r.username} out on every device?`,
      delete: `Delete the account ${r.username}? Its settings, picture and saved games are deleted and the name can't be registered again. Its online games stay, so ratings don't change; void them separately if needed.`,
    }[act];
    if (!(await confirmDialog(ask, { ok: act === 'delete' ? 'Delete account' : 'OK' }))) return;
    await php(act, { method: 'POST', body: { id: r.id } });
    loaders.users();
  } catch (err) {
    fail(err);
  }
});
$('#pw-cancel').on('click', () => document.getElementById('pw-modal').close());
$('#pw-form').on('submit', async (e) => {
  e.preventDefault();
  try {
    await php('password', { method: 'POST', body: { id: pwTarget.id, password: $('#pw-input').val() } });
    document.getElementById('pw-modal').close();
  } catch (err) {
    $('#pw-error').text(err.message);
  }
});

// ---------- settings ----------
function renderSettings(s) {
  const reg = s.registration_override === null ? 'default' : s.registration_override ? 'open' : 'closed';
  $(`input[name=reg][value=${reg}]`).prop('checked', true);
  $('#s-reg-env').text(s.registration_env ? 'open' : 'closed');
  $('#s-reg-now').text(s.registration ? 'open' : 'closed');
  $('#s-admins').html(s.admins.map((a) => badge(a, 'ok')).join(' ') || '—');
}
loaders.settings = async () => {
  try {
    renderSettings(await php('settings'));
  } catch (e) {
    fail(e);
  }
  fetch(new URL('version.json', ROOT), { cache: 'no-store' }).then((r) => r.json()).then((v) => $('#s-version').text(`Build ${v.build} (${v.date})`), () => $('#s-version').text('—'));
};
$('input[name=reg]').on('change', async (e) => {
  const v = { default: null, open: true, closed: false }[e.currentTarget.value];
  try {
    renderSettings(await php('settings', { method: 'POST', body: { registration: v } }));
  } catch (err) {
    fail(err);
  }
});

function debounce(fn, ms) {
  let t;
  return (...a) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
}

// ---------- start ----------
hydrateIcons();
(async () => {
  let who;
  try {
    who = await req('auth.php?a=me');
  } catch {
    who = null;
  }
  const user = who?.user;
  if (!user?.admin) {
    $('#admin-denied').html(user
      ? `Signed in as <b>${esc(user.username)}</b>, which is not an admin. Admins are listed in <code>CHESS_ADMIN_USERS</code>.`
      : `Sign in with an admin account on the <a href="./">board</a> first.`).prop('hidden', false);
    return;
  }
  me = user.username.toLowerCase();
  $('#admin-user').text(user.username);
  $('#admin-app').prop('hidden', false);
  const start = location.hash.slice(1);
  showTab(loaders[start] ? start : 'overview');
})();
