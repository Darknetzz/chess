// Admin page (admin.html): overview, all online games (void / abort / delete / new token), rating ladders, accounts, site settings.
// Accounts in ADMIN_USERS only; the web app (api/admin.php) and the bot service (/api/games/admin/*) each check that.
import { icon, hydrateIcons } from './icons.js';
import { esc, endText, ratingHtml, rankHtml } from './util.js';
import { confirmDialog, alertDialog } from './dialog.js';
import { initNav } from './nav.js';
import { api } from './api.js';
import { initProfile } from './profile.js';
import { pieceUrl } from './board.js';
import { initAccountEdit } from './account-edit.js';
import { initSettingsUi } from './settings-ui.js';
import { initKeysSection } from './account.js';
import { avatarHtml, noteAvatar } from './avatar.js';
import * as Settings from './settings.js';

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
/** "just now", "5 min ago", "3 h ago", "2 days ago", then the date. */
const ago = (ms) => {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 120) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)} day${s < 86400 * 2 ? '' : 's'} ago`;
  return fmtDay(ms);
};
const fmtMs = (ms) => (ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`);
const btn = (act, name, title, extra = '', label = '') => `<button type="button" class="icon-btn${act === 'delete' ? ' danger' : ''}" data-act="${act}" title="${esc(title)}" aria-label="${esc(title)}" ${extra}>${icon(name)}${label}</button>`;
const badge = (text, cls = '') => `<span class="badge ${cls}">${esc(text)}</span>`;
/** Account name that opens its profile card on this page (profile.js handles [data-user]); ctrl/middle-click opens the board's profile link. */
const userLink = (u, text = u, cls = '') => `<a href="${ROOT}?player=${encodeURIComponent(u)}" data-user="${esc(u)}"${cls ? ` class="${cls}"` : ''}>${esc(text)}</a>`;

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

// ---------- view preferences (saved to the admin's account) ----------
// Filter fields (not the free-text ones) and each table's page length and sort order, as a flat object: admin.php?a=prefs.
const PREF_FIELDS = ['g-status', 'g-type', 'g-voided', 'g-outcome', 'r-kind', 'f-view', 'f-min', 'f-max'];
let prefs = {};
let prefsTimer = null;
function savePrefs(keepalive = false) {
  clearTimeout(prefsTimer);
  prefsTimer = null;
  return fetch(new URL('admin.php?a=prefs', API), {
    method: 'POST', credentials: 'same-origin', keepalive,
    headers: { 'X-Requested-With': 'chess', 'Content-Type': 'application/json' },
    body: JSON.stringify(prefs),
  }).catch(() => {});
}
function setPref(k, v) {
  if (prefs[k] === v) return;
  prefs[k] = v;
  clearTimeout(prefsTimer);
  prefsTimer = setTimeout(savePrefs, 400);
}
addEventListener('pagehide', () => prefsTimer && savePrefs(true));
function applyFieldPrefs() {
  for (const id of PREF_FIELDS) {
    const v = prefs[id];
    if (typeof v !== 'string') continue;
    const el = document.getElementById(id);
    if (el.tagName !== 'SELECT' || [...el.options].some((o) => o.value === v)) el.value = v;
  }
  syncOutcome(); // win / loss need an account, which isn't kept
}
$(PREF_FIELDS.map((id) => `#${id}`).join(', ')).on('change', (e) => setPref(e.target.id, e.target.value));
/** DataTable options with the saved page length and sort order; track() keeps them saved when they change. */
function tablePrefs(name, { pageLength, order, lengthMenu = [10, 25, 50, 100], columns }) {
  const len = prefs[`${name}.len`];
  const saved = typeof prefs[`${name}.order`] === 'string'
    ? prefs[`${name}.order`].split(',').map((p) => p.split(':')).map(([c, d]) => [Number(c), d])
      .filter(([c, d]) => Number.isInteger(c) && columns[c] && columns[c].orderable !== false && (d === 'asc' || d === 'desc'))
    : [];
  return {
    pageLength: lengthMenu.includes(len) ? len : pageLength,
    lengthMenu,
    order: saved.length ? saved : order,
    columns,
  };
}
function track(name, t) {
  t.on('length.dt', (e, s, len) => setPref(`${name}.len`, len));
  t.on('order.dt', () => setPref(`${name}.order`, t.order().map(([c, d]) => `${c}:${d}`).join(',').slice(0, 64)));
  return t;
}

// ---------- overview ----------
loaders.overview = async () => {
  try {
    const [o, ver] = await Promise.all([bot('overview'), fetch(new URL('version.json', ROOT), { cache: 'no-store' }).then((r) => r.json()).catch(() => null)]);
    const g = o.games;
    const card = (ic, n, label) => `<div class="ov-card">${icon(ic)}<b>${esc(n)}</b><span>${esc(label)}</span></div>`;
    const group = (ic, title, cards) => `<div class="ov-group" style="--n: ${cards.length}"><h3>${icon(ic)}${esc(title)}</h3><div class="ov-cards">${cards.join('')}</div></div>`;
    const pool = (ic, p, label) => (p ? card(ic, `${p.running}/${p.max_procs}`, `${label}: busy, ${p.queued} queued (depth ${p.max_depth}, ${p.max_ms} ms)`) : card(ic, 'off', label));
    const fp = o.fair_play;
    $('#ov-cards').html([
      group('swords', 'Games', [
        card('chess-king', g.total, 'games'), card('circle-play', g.ongoing, 'ongoing'), card('radio', o.live, 'live now (both connected)'),
        card('circle-check', g.finished, 'finished'), card('circle-x', g.aborted, 'aborted'), card('ban', g.voided, 'voided'),
      ]),
      group('history', 'Activity', [card('calendar', g.day, 'created today'), card('calendar-range', g.week, 'created this week')]),
      group('users', 'Players & clients', [
        card('trophy', o.rated_players.overall, 'rated players'), card('bot', g.stockfish, 'vs Stockfish'), card('sparkles', g.mcp, 'used via MCP'),
      ]),
      group('cpu', 'Engines', [
        pool('gauge', o.engines, 'Game engines'), pool('microscope', o.analysis, 'Analysis engines'), pool('shield-check', o.scans, 'Fair-play scans'),
        ...(fp ? [card('flag', fp.enabled ? fp.open : 'off', fp.enabled ? `fair-play flags to review (${fp.pending} scans waiting)` : 'fair play')] : []),
      ]),
      group('server', 'Server', [
        card('tag', ver ? `Build ${ver.build}` : '—', ver ? `version (${ver.date})` : 'version'),
        card('clock', `${Math.floor(o.uptime_s / 3600)} h ${Math.floor(o.uptime_s / 60) % 60} min`, 'uptime'),
        card('memory-stick', o.in_memory, 'games in memory'),
      ]),
    ].join(''));
    const c = o.config;
    const rows = [
      ['Default move time', fmtMs(c.default_move_time_ms)], ['Games per IP per hour', c.create_per_hour], ['Proxy hops', c.proxy_hops],
      ['Long-poll', fmtMs(c.wait_ms)], ['MCP endpoint', c.mcp ? 'on' : 'off (no MCP_TOKEN)'], ['MCP library key', c.mcp_library_key ? 'set' : 'not set'],
      ['Elo', `start ${c.elo.start}, K ${c.elo.k}`],
    ];
    $('#ov-config').html(rows.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join(''));
  } catch (e) {
    $('#ov-cards').html(`<p class="error">${esc(e.message)}</p>`);
  }
};

// ---------- games ----------
/** 'win' / 'loss' / 'draw' for side c ('w' / 'b') of a finished game, else null. */
function outcomeOf(r, c) {
  if (r.result === '1/2-1/2') return 'draw';
  if (r.result === '1-0') return c === 'w' ? 'win' : 'loss';
  if (r.result === '0-1') return c === 'b' ? 'win' : 'loss';
  return null;
}

function sideHtml(r, c) {
  const s = c === 'w' ? r.white : r.black;
  const name = s.engine ? (s.engine.browser ? (s.name || 'Stockfish (browser)') : `Stockfish ${s.engine.level}`) : s.name || s.user || 'Guest';
  const o = outcomeOf(r, c);
  const cls = `side-name ${o === 'win' ? 'won' : o === 'loss' ? 'lost' : 'neutral'}`;
  const label = s.user
    ? `<a href="${ROOT}?player=${encodeURIComponent(s.user)}" data-user="${esc(s.user)}" class="${cls}" title="@${esc(s.user)}">${esc(name)}</a>`
    : `<span class="${cls}">${esc(name)}</span>`;
  const color = c === 'w' ? 'White' : 'Black';
  const king = `<img class="side-king" src="${pieceUrl(c, 'k')}" alt="${color}" title="${color}">`;
  const d = s.delta == null ? '' : `<span class="delta ${s.delta >= 0 ? 'up' : 'down'}">${s.delta >= 0 ? '+' : ''}${s.delta.toFixed(1)}</span>`;
  return `<span class="side">${king}${label} ${d}</span>`;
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
    const p = r.paused ? ` ${badge('paused', 'warn')}` : '';
    return `${badge('ongoing', 'live')}${p} <span class="muted">${c ? `${c.white ? '●' : '○'}${c.black ? '●' : '○'}` : ''}</span>`;
  }
  // Filtered to one account: its win / loss / draw. Otherwise the names' colours show who won; only a draw is spelled out.
  const user = $('#g-user').val().trim().toLowerCase();
  const side = user && (r.white.user?.toLowerCase() === user ? 'w' : r.black.user?.toLowerCase() === user ? 'b' : null);
  const o = side ? outcomeOf(r, side) : r.result === '1/2-1/2' ? 'draw' : null;
  const head = o ? `<b class="outcome ${o}">${{ win: 'Win', loss: 'Loss', draw: 'Draw' }[o]}</b> ` : '';
  const text = endText(r.status, r.reason);
  return `${head}<span class="muted">${esc(o === 'draw' && text.startsWith('Draw') ? text.replace(/^Draw ?/, '') : text)}</span>`;
}

function gameActions(r) {
  const b = [btn(r.voided ? 'unvoid' : 'void', r.voided ? 'undo-2' : 'ban', r.voided ? 'Restore: count it again' : 'Void: keep it, but drop it from ratings and stats')];
  if (r.status === 'ongoing') {
    b.push(btn('token', 'key-round', 'New token for White', 'data-side="white"', 'W'), btn('token', 'key-round', 'New token for Black', 'data-side="black"', 'B'));
    b.push(r.paused
      ? btn('resume', 'play', `Resume: time runs again from where it stood (paused ${fmtDate(r.paused.at)}${r.paused.by ? ` by @${r.paused.by}` : ''})`)
      : btn('pause', 'pause', 'Pause (technical pause): stop all timers and moves until resumed'));
    b.push(btn('abort', 'x', 'Abort (no result)'));
  } else b.push(btn('delete', 'trash-2', 'Delete for good'));
  return `<div class="acts">${b.join('')}</div>`;
}

const GAME_ORDER = ['created', 'last', null, null, null, 'ply', null, null];
loaders.games = () => {
  tables.games = track('games', new DataTable('#games-table', {
    serverSide: true,
    processing: true,
    searchDelay: 350,
    language: { search: 'Search id / name / account:' },
    rowId: 'game_id',
    ajax: (d, callback) => {
      const o = d.order?.[0];
      const q = new URLSearchParams({
        draw: d.draw, start: d.start, length: d.length, search: d.search?.value || '',
        status: $('#g-status').val(), user: $('#g-user').val().trim(),
        type: $('#g-type').val(), voided: $('#g-voided').val(), outcome: $('#g-outcome').val(),
        order: (o && GAME_ORDER[o.column]) || 'created', dir: o?.dir || 'desc',
      });
      bot(`games?${q}`).then(callback, (e) => {
        callback({ draw: d.draw, recordsTotal: 0, recordsFiltered: 0, data: [] });
        fail(e);
      });
    },
    ...tablePrefs('games', { pageLength: 50, lengthMenu: [25, 50, 100, 250, 500], order: [[0, 'desc']], columns: [
      { title: 'Game', data: 'game_id', render: (id, t, r) => `<a href="${ROOT}?game=${id}" target="_blank" rel="noopener" class="mono">${id}</a><br><span class="muted">${fmtDate(r.created_at)}</span>` },
      { title: 'Last move', data: 'last_move_at', render: (v) => (v ? `<span class="muted" title="${esc(fmtDate(v))}">${esc(ago(v))}</span>` : '<span class="muted">—</span>') },
      { title: 'White', data: 'white', orderable: false, render: (v, t, r) => sideHtml(r, 'w') },
      { title: 'Black', data: 'black', orderable: false, render: (v, t, r) => sideHtml(r, 'b') },
      { title: 'Result', data: null, orderable: false, render: (v, t, r) => resultHtml(r) },
      { title: 'Moves', data: 'ply', className: 'dt-right', render: (p) => Math.ceil(p / 2) },
      { title: 'Flags', data: null, orderable: false, render: (v, t, r) => `${flagsHtml(r)}<br><span class="muted">${r.clock ? `${r.clock.initial_ms / 60000}+${r.clock.increment_ms / 1000}` : `${fmtMs(r.move_time_ms)}/move`}${r.creator ? ` · by @${esc(r.creator)}` : ''}</span>` },
      { title: '', data: null, orderable: false, className: 'dt-right', render: (v, t, r) => gameActions(r) },
    ] }),
    createdRow: (row, r) => row.classList.toggle('voided', r.voided),
  }));
};
const reloadGames = () => tables.games?.ajax.reload(null, false);
$('#g-status, #g-type, #g-voided, #g-outcome').on('change', reloadGames);
/** Wins / losses are counted from the account filter's side: only offered while one is set. */
function syncOutcome() {
  const none = !$('#g-user').val().trim();
  if (none && ['win', 'loss'].includes($('#g-outcome').val())) $('#g-outcome').val(''); // before disabling: .val() skips disabled options
  $('#g-outcome option[value=win], #g-outcome option[value=loss]').prop('disabled', none);
}
$('#g-user').on('input', () => syncOutcome()).on('input', debounce(reloadGames, 350));
$('#g-reload').on('click', reloadGames);

/** Games tab filtered to one account. */
function gamesOf(user) {
  $('#g-user').val(user);
  $('#g-status').val('all');
  $('#g-type, #g-voided, #g-outcome').val('');
  syncOutcome();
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
    } else if (act === 'pause' || act === 'resume') {
      await bot(`games/${id}/pause`, { method: 'POST', body: { paused: act === 'pause' } });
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
      showSecret(`New ${side} token`, 'The old token of this side stops working. Open the link to play that side, or hand the token to a bot.', s.token,
        `${ROOT}?game=${id}#token=${encodeURIComponent(s.token)}`);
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
$(document).on('click', '[data-copy]', async (e) => {
  const input = $(e.currentTarget.dataset.copy)[0];
  input.select();
  try {
    await navigator.clipboard.writeText(input.value);
  } catch {
    document.execCommand('copy');
  }
});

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
    tables.ratings = track('ratings', new DataTable('#ratings-table', {
      data: [],
      ...tablePrefs('ratings', { pageLength: 50, order: [[0, 'asc']], columns: [
        { title: '#', data: 'rank', className: 'dt-right', render: (v, t) => (t === 'display' ? rankHtml(v) : v) },
        { title: 'Player', data: 'user', render: (u, t) => (t !== 'display' ? u : `<div class="u-acc-in">${avatarHtml({ name: u, user: u }, 'sm')}${userLink(u)}</div>`) },
        { title: 'Rating', data: 'rating', className: 'dt-right', render: (v, t) => (t === 'display' ? ratingHtml(v) : v) },
        { title: 'Peak', data: 'peak', className: 'dt-right', render: (v, t) => (t === 'display' ? ratingHtml(v, 'sm') : v) },
        { title: 'Games', data: 'games', className: 'dt-right' },
        { title: 'W', data: 'wins', className: 'dt-right' },
        { title: 'D', data: 'draws', className: 'dt-right' },
        { title: 'L', data: 'losses', className: 'dt-right' },
        { title: 'Score', data: null, className: 'dt-right', render: (v, t, r) => `${Math.round(((r.wins + r.draws / 2) / r.games) * 100)}%` },
        { title: '', data: 'user', orderable: false, className: 'dt-right', render: (u) => `<div class="acts">${btn('games', 'history', `Games of ${u}`)}</div>` },
      ] }),
    }));
  }
  fillRatings();
};
$('#r-kind').on('change', () => ladders && fillRatings());
$('#ratings-table').on('click', 'button[data-act=games]', (e) => gamesOf(tables.ratings.row(e.currentTarget.closest('tr')).data().user));

// ---------- fair play ----------
const pct = (x) => (x == null ? '—' : `${Math.round(x * 100)}%`);
const FAIR_QUERY = {
  open: { review: 'open' }, scored: { status: 'done' }, unflagged: { status: 'done', below_flag: true }, flagged: { flagged: '1' }, confirmed: { review: 'confirmed' }, cleared: { review: 'cleared' }, all: {},
  pending: { status: 'pending' }, skipped: { status: 'skipped' }, error: { status: 'error' },
};
function fairPlayer(r) {
  const who = r.user ? userLink(r.user, `@${r.user}`) : esc(r.name || 'Guest');
  return `${who} <span class="muted">(${esc(r.side)})</span>${r.opponent ? `<br><span class="muted">vs ${esc(r.opponent)}</span>` : ''}`;
}
function fairScore(r) {
  if (r.status !== 'done') return `${badge(r.status, r.status === 'error' ? 'bad' : '')}${r.error ? `<br><span class="muted">${esc(r.error)}</span>` : ''}`;
  const tip = `Suspicion score ${r.score} of 100${r.flagged ? ': flagged' : ''} (flag from ${fairFlagScore})`;
  return `<span class="fp-score" title="${tip}">${badge(String(r.score), r.flagged ? 'bad' : r.score >= 50 ? 'warn' : 'ok')}<span class="muted">/100</span></span>`
    + `${r.review ? ` ${badge(r.review, r.review === 'confirmed' ? 'bad' : 'ok')}` : ''}`;
}
// Which values add to the score: same thresholds as scoreSide() in bot/anticheat.mjs.
const FAIR_HOT = {
  top1: (v) => v > 0.5, acpl: (v) => v < 40, cv: (v) => v < 0.5, away: (v) => v > 0,
};
const hot = (kind, v, html) => (v != null && FAIR_HOT[kind](v) ? `<span class="fp-hot" title="Adds to the score">${html}</span>` : html);
const FAIR_TIPS = {
  score: 'Suspicion score 0–100 from the values below. Only says where to look.',
  engine: "Share of the player's moves that were Stockfish's best move, and that were in its top 3",
  acpl: 'ACPL: average centipawns lost per move compared with Stockfish. Lower = closer to the engine',
  think: 'Average think time per move. Variation = spread ÷ average: very low means suspiciously even times',
  away: 'How often and how long the player left the tab while it was their move, and the share of their think time',
};
const th = (label, tip) => `<span title="${esc(tip)}">${label}</span>`;
const fairBest = (r) => `best move ${hot('top1', r.engine.top1, `<b>${pct(r.engine.top1)}</b>`)}`;
const fairTop3 = (r) => `top 3 ${pct(r.engine.top3)}`;
const fairAcpl = (r) => (r.engine?.acpl == null ? '—' : hot('acpl', r.engine.acpl, `${r.engine.acpl} cp`));
const fairThink = (r) => (r.times ? `${(r.times.mean_ms / 1000).toFixed(1)} s avg` : '—');
const fairVar = (r) => (r.times ? `variation ${hot('cv', r.times.cv, r.times.cv ?? '—')}` : '');
const fairAway = (r) => (r.focus ? hot('away', r.focus.away_share, `${r.focus.blurs ?? 0}× · ${fmtMs(r.focus.away_ms ?? 0)}`) : '—');
const fairAwayShare = (r) => (r.focus?.away_share != null ? `${pct(r.focus.away_share)} of think time` : '');
const twoLines = (a, b) => (b ? `${a}<br><span class="muted">${b}</span>` : a);
function fairActions(r) {
  const gap = '<span class="icon-btn acts-gap" aria-hidden="true"></span>';
  const done = r.status === 'done';
  const b = [btn('f-detail', 'eye', 'Per-move details'),
    done && r.review !== 'cleared' ? btn('f-clear', 'check', 'Clear: nothing wrong') : gap,
    done && r.review !== 'confirmed' ? btn('f-confirm', 'flag', 'Confirm: engine help') : gap,
    done && r.review ? btn('f-reopen', 'undo-2', 'Open the review again') : gap,
    btn('f-scan', 'rotate-ccw', 'Scan again'),
    r.voided === false ? btn('f-void', 'ban', 'Void the game: drop it from ratings and stats') : gap];
  return `<div class="acts">${b.join('')}</div>`;
}
loaders.fairplay = () => {
  if (!tables.fairplay) {
    tables.fairplay = track('fairplay', new DataTable('#fair-table', {
      data: [],
      rowId: (r) => `${r.game_id}-${r.side}`,
      ...tablePrefs('fairplay', { pageLength: 50, order: [[0, 'desc']], columns: [
        { title: 'Scanned', data: 'updated_at', render: (v, t) => (t === 'display' ? `<span class="muted">${fmtDate(v)}</span>` : v) },
        { title: 'Game', data: 'game_id', render: (id, t, r) => `<a href="${ROOT}?game=${id}" target="_blank" rel="noopener" class="mono">${id}</a><br><span class="muted">${esc(r.result ?? '')}</span>${r.voided ? ` ${badge('voided', 'bad')}` : r.rated ? ` ${badge('rated')}` : ''}` },
        { title: 'Player', data: null, orderable: false, render: (v, t, r) => fairPlayer(r) },
        { title: th('Score', FAIR_TIPS.score), data: 'score', className: 'dt-right', render: (v, t, r) => (t === 'display' ? fairScore(r) : v ?? -1) },
        { title: th('Engine match', FAIR_TIPS.engine), data: null, className: 'dt-left', render: (v, t, r) => (t === 'display' ? (r.engine ? twoLines(fairBest(r), `${fairTop3(r)} · of ${r.engine.moves_scored} moves`) : '—') : r.engine?.top1 ?? -1) },
        { title: th('Avg loss', FAIR_TIPS.acpl), data: null, className: 'dt-right', render: (v, t, r) => (t === 'display' ? twoLines(fairAcpl(r), r.engine?.acpl != null ? 'ACPL' : '') : r.engine?.acpl ?? 1e9) },
        { title: th('Think time', FAIR_TIPS.think), data: null, className: 'dt-left', render: (v, t, r) => (t === 'display' ? twoLines(fairThink(r), fairVar(r)) : r.times?.mean_ms ?? -1) },
        { title: th('Left tab', FAIR_TIPS.away), data: null, className: 'dt-left', render: (v, t, r) => (t === 'display' ? twoLines(fairAway(r), fairAwayShare(r)) : r.focus?.away_share ?? -1) },
        { title: '', data: null, orderable: false, className: 'dt-right', render: (v, t, r) => fairActions(r) },
      ] }),
    }));
  }
  return reloadFair();
};
let fairFlagScore = 75;
async function reloadFair() {
  const { below_flag: belowFlag, ...view } = FAIR_QUERY[$('#f-view').val()];
  const q = new URLSearchParams({ ...view, limit: 500 });
  const user = $('#f-user').val().trim();
  if (user) q.set('user', user);
  const bound = (sel) => {
    const n = Number.parseInt($(sel).val(), 10);
    return Number.isInteger(n) ? Math.min(100, Math.max(0, n)) : null;
  };
  const min = bound('#f-min');
  let max = bound('#f-max');
  if (belowFlag) max = Math.min(max ?? 100, Math.max(0, fairFlagScore - 1));
  if (min != null) q.set('min_score', min);
  if (max != null) q.set('max_score', max);
  try {
    const d = await bot(`anticheat?${q}`);
    const s = d.stats;
    if (s.flag_score !== fairFlagScore && belowFlag) {
      fairFlagScore = s.flag_score; // first load learned the real threshold: ask again with it
      return reloadFair();
    }
    fairFlagScore = s.flag_score;
    const capped = d.reports.length >= 500 ? ' Showing the newest 500 matches: narrow the filters to see older ones.' : '';
    const chip = (n, label, cls = '', tip = '') => `<span class="fp-chip${cls ? ` ${cls}` : ''}"${tip ? ` title="${tip}"` : ''}><b>${n}</b> ${label}</span>`;
    $('#f-stats').html((s.enabled
      ? `<span class="fp-chips"><span class="fp-chip lead" title="A game is flagged when its score reaches this">flag from score <b>${s.flag_score}</b></span>`
        + `${chip(s.open, 'to review', s.open ? 'warn' : '', 'Flagged and not yet cleared or confirmed')}${chip(s.flagged, 'flagged in all')}`
        + `${chip(s.done, 'scored')}${chip(s.skipped, 'too short', '', 'Too few moves to judge')}${chip(s.pending, 'waiting', '', 'Queued for a scan')}`
        + `${chip(s.error, 'failed', s.error ? 'bad' : '')}</span>`
      : `Fair play is <b>off</b> (<code>ANTICHEAT_ENABLED</code>): finished games are not queued. ${s.flagged} flagged earlier.`) + capped);
    tables.fairplay.clear().rows.add(d.reports).draw();
  } catch (e) {
    fail(e);
  }
}
$('#f-view').on('change', () => reloadFair());
$('#f-user, #f-min, #f-max').on('input', debounce(() => reloadFair(), 350));
$('#f-reload').on('click', () => reloadFair());
$('#fair-close').on('click', () => document.getElementById('fair-modal').close());

async function fairDetail(id, side) {
  const g = await bot(`anticheat/${id}`);
  $('#fair-title').text(`Fair play: game ${id}`);
  const RANK = ['other', 'best', '2nd', '3rd'];
  const html = g.sides.map((r) => {
    const moves = (r.moves || []).map((m) => {
      const n = Math.ceil(m.ply / 2);
      const num = m.ply % 2 ? `${n}.` : `${n}…`;
      const cls = m.rank === 1 ? 'fp-r1' : m.rank ? 'fp-r23' : 'fp-r0';
      return `<span class="fp-mv ${cls}" title="Move ${num} (ply ${m.ply}): ${m.rank ? `engine choice #${m.rank}` : 'not in the engine\'s top 3'}, lost ${m.loss} cp">`
        + `<span class="muted">${num}</span> ${RANK[m.rank] ?? m.rank}${m.loss > 0 ? ` <span class="muted">−${m.loss} cp</span>` : ''}</span>`;
    }).join('');
    const rows = [
      ['Engine match', r.engine ? `${fairBest(r)}, ${fairTop3(r)}` : '—', FAIR_TIPS.engine],
      ['Avg loss (ACPL)', r.engine ? `${fairAcpl(r)} <span class="muted">over ${r.engine.moves_scored} moves</span>` : '—', FAIR_TIPS.acpl],
      ['Think time', r.times ? `${fairThink(r)}, ${fairVar(r)}` : '—', FAIR_TIPS.think],
      ['Left tab', r.focus ? `${fairAway(r)}${fairAwayShare(r) ? ` <span class="muted">(${fairAwayShare(r)})</span>` : ''}` : '—', FAIR_TIPS.away],
      ...(r.note ? [[`Note${r.reviewer ? ` by ${esc(r.reviewer)}` : ''}`, esc(r.note), '']] : []),
    ].map(([k, v, tip]) => `<tr><th${tip ? ` title="${esc(tip)}"` : ''}>${k}</th><td>${v}</td></tr>`).join('');
    return `<section class="fp-side${r.side === side ? '' : ' other'}"><h3>${fairPlayer(r)}</h3><p>${fairScore(r)}</p>
      <table class="kv">${rows}</table>
      ${moves ? `<p class="hint-text fp-legend">Each move: <span><span class="fp-key fp-r1"></span>engine's best</span> <span><span class="fp-key fp-r23"></span>2nd/3rd choice</span> <span><span class="fp-key fp-r0"></span>other</span> · centipawns lost when above 0</p><div class="fp-moves">${moves}</div>` : ''}</section>`;
  }).join('<hr>');
  $('#fair-body').html(html || '<p>No report yet.</p>');
  document.getElementById('fair-modal').showModal();
}

$('#fair-table').on('click', 'button[data-act]', async (e) => {
  const r = tables.fairplay.row(e.currentTarget.closest('tr')).data();
  const act = e.currentTarget.dataset.act;
  try {
    if (act === 'f-detail') return await fairDetail(r.game_id, r.side);
    if (act === 'f-scan') await bot(`anticheat/${r.game_id}/scan`, { method: 'POST', body: {} });
    else if (act === 'f-void') {
      if (!(await confirmDialog(`Void game ${r.game_id}? It stays on record but no longer counts for ratings and stats.`, { ok: 'Void' }))) return;
      await bot(`games/${r.game_id}/void`, { method: 'POST', body: { voided: true } });
      loaded.delete('ratings');
      loaded.delete('games');
    } else {
      const review = { 'f-clear': 'cleared', 'f-confirm': 'confirmed', 'f-reopen': null }[act];
      await bot(`anticheat/${r.game_id}/review`, { method: 'POST', body: { side: r.side, review } });
    }
    await reloadFair();
    loaded.delete('overview');
  } catch (err) {
    fail(err);
  }
});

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
  for (const u of users) noteAvatar(u.username, u.avatar);
  const known = new Set(users.map((u) => u.username.toLowerCase()));
  // Usernames still on games but without an account (deleted accounts).
  for (const p of players) if (!known.has(p.user.toLowerCase())) rows.push({ id: null, username: p.user, name: null, online: p, created_at: null, last_seen: null, saved_games: 0, api_keys: 0, avatar: 0 });
  if (!tables.users) {
    tables.users = track('users', new DataTable('#users-table', {
      data: [],
      ...tablePrefs('users', { pageLength: 50, order: [[2, 'desc']], columns: [
        { title: 'Account', data: 'username', className: 'u-acc', render: (u, t, r) => (t !== 'display' ? u : `<div class="u-acc-in">${avatarHtml({ user: r.id === null ? null : u, name: u }, 'sm')}${userLink(u)}${userBadges(r)}</div>`) },
        { title: 'Name', data: 'name', className: 'u-name', render: (v, t) => (t !== 'display' ? v ?? '' : v ? esc(v) : '<span class="muted">—</span>') },
        { title: 'Joined', data: 'created_at', render: (v, t) => (t === 'display' ? fmtDay(v && v * 1000) : v ?? 0) },
        { title: 'Last seen', data: 'last_seen', render: (v, t) => (t === 'display' ? (v ? `<span title="${esc(fmtDate(v * 1000))}">${esc(ago(v * 1000))}</span>` : '<span class="muted">—</span>') : v ?? 0) },
        { title: 'Rating', data: (r) => r.online?.ratings?.overall?.rating ?? null, className: 'dt-right', render: (v, t) => (t === 'display' ? (v == null ? '—' : ratingHtml(v)) : v ?? 0) },
        { title: 'Online games', data: (r) => r.online?.finished ?? 0, className: 'dt-right', render: (v, t, r) => (t === 'display' ? `${v}${r.online?.ongoing ? ` <span class="muted">+${r.online.ongoing} on</span>` : ''}` : v) },
        { title: 'Created', data: (r) => r.online?.created ?? 0, className: 'dt-right' },
        { title: 'Last played', data: (r) => r.online?.last ?? null, render: (v, t) => (t === 'display' ? fmtDay(v) : v ?? 0) },
        { title: 'Saved', data: 'saved_games', className: 'dt-right' },
        { title: 'Keys', data: 'api_keys', className: 'dt-right', render: (v, t) => (t === 'display' ? (v ? `${icon('key-round')} ${v}` : '') : v) },
        { title: '', data: null, orderable: false, className: 'dt-right', render: (v, t, r) => userActions(r) },
      ] }),
    }));
  }
  tables.users.clear().rows.add(rows).draw();
};

function userBadges(r) {
  const b = [];
  if (r.admin === 'env') b.push(badge('admin (env)', 'ok'));
  if (r.admin === 'granted') b.push(badge('admin', 'ok'));
  if (r.bot) b.push(badge('bot'));
  if (r.banned_at) b.push(`<span class="badge bad" title="${esc(`Banned ${fmtDate(r.banned_at * 1000)}${r.ban_reason ? `: ${r.ban_reason}` : ''}`)}">banned</span>`);
  if (r.id === null) b.push(badge('no account', 'warn'));
  return b.length ? `<span class="u-badges">${b.join('')}</span>` : '';
}

function userActions(r) {
  const b = [];
  if (r.id !== null) b.push(btn('edit', 'user-pen', 'Edit: display name, password, picture, bot account, API keys, admin, ban, delete'));
  b.push(btn('games', 'history', 'Their games'));
  return `<div class="acts">${b.join('')}</div>`;
}

$('#users-table').on('click', 'button[data-act]', (e) => {
  const r = tables.users.row(e.currentTarget.closest('tr')).data();
  const act = e.currentTarget.dataset.act;
  if (act === 'games') gamesOf(r.username);
  if (act === 'edit') openEdit(r.id);
});

/** Account actions in the edit dialog (not for your own account): admin rights, ban, log out, delete. */
function accountActions(u, section, ctx) {
  if (u.username.toLowerCase() === me) return;
  const b = [];
  if (u.admin !== 'env' && !u.banned_at) b.push(u.admin ? ['unadmin', 'shield-off', 'Take away admin'] : ['makeadmin', 'shield-check', 'Make admin']);
  if (!u.admin) b.push(u.banned_at ? ['unban', 'undo-2', 'Lift ban'] : ['ban', 'ban', 'Ban']);
  b.push(['logout', 'log-out', 'Log out everywhere'], ['delete', 'user-x', 'Delete account']);
  const state = u.admin === 'env' ? 'Admin (set in the environment).' : u.admin ? 'Admin.' : u.banned_at
    ? `Banned ${fmtDate(u.banned_at * 1000)}${u.ban_reason ? `: ${u.ban_reason}` : ''}.` : '';
  section.innerHTML = `<h3>Account</h3><div class="edit-row">${b.map(([act, ic, label]) => `<button type="button" data-act="${act}"${act === 'delete' ? ' class="danger"' : ''}>${icon(ic)}<span class="lbl">${label}</span></button>`).join('')}</div>`
    + (state ? `<p class="hint-text">${esc(state)}</p>` : '');
  section.querySelectorAll('button[data-act]').forEach((el) => el.addEventListener('click', () => accountAct(u, el.dataset.act, ctx)));
}

let banTarget = null;
async function accountAct(r, act, ctx) {
  try {
    if (act === 'ban') {
      banTarget = { r, ctx };
      $('#ban-user').text(r.username);
      $('#ban-reason').val('');
      $('#ban-error').text('');
      document.getElementById('ban-modal').showModal();
      return;
    }
    const call = {
      makeadmin: ['admin', { admin: true }], unadmin: ['admin', { admin: false }], unban: ['ban', { banned: false }],
    }[act];
    const ask = {
      makeadmin: `Make ${r.username} an admin? They get this page, including user management and settings.`,
      unadmin: `Take away ${r.username}'s admin rights?`,
      unban: `Lift the ban on ${r.username}?`,
      logout: `Log ${r.username} out on every device?`,
      delete: `Delete the account ${r.username}? Its settings, picture and saved games are deleted and the name can't be registered again. Its online games stay, so ratings don't change; void them separately if needed.`,
    }[act];
    if (!(await confirmDialog(ask, { ok: act === 'delete' ? 'Delete account' : 'OK' }))) return;
    await php(call ? call[0] : act, { method: 'POST', body: { id: r.id, ...(call ? call[1] : {}) } });
    ctx.changed();
    if (act === 'delete') return ctx.close();
    await ctx.reload();
    ctx.msg({ makeadmin: 'Now an admin.', unadmin: 'No longer an admin.', unban: 'Ban lifted.', logout: 'Logged out everywhere.' }[act]);
  } catch (err) {
    ctx.msg(err.message || String(err), true);
  }
}
$('#ban-cancel').on('click', () => document.getElementById('ban-modal').close());
$('#ban-form').on('submit', async (e) => {
  e.preventDefault();
  try {
    const { r, ctx } = banTarget;
    await php('ban', { method: 'POST', body: { id: r.id, banned: true, reason: $('#ban-reason').val() } });
    document.getElementById('ban-modal').close();
    ctx.changed();
    await ctx.reload();
    ctx.msg('Banned and logged out everywhere.');
  } catch (err) {
    $('#ban-error').text(err.message);
  }
});
$('#u-create').on('click', () => {
  $('#create-name, #create-pw').val('');
  $('#create-admin').prop('checked', false);
  $('#create-error').text('');
  document.getElementById('create-modal').showModal();
});
$('#create-cancel').on('click', () => document.getElementById('create-modal').close());
$('#create-form').on('submit', async (e) => {
  e.preventDefault();
  try {
    await php('create', { method: 'POST', body: { username: $('#create-name').val().trim(), password: $('#create-pw').val(), admin: $('#create-admin').prop('checked') } });
    document.getElementById('create-modal').close();
    loaders.users();
  } catch (err) {
    $('#create-error').text(err.message);
  }
});
// ---------- edit dialog: display name, password, picture, bot account, API keys (js/account-edit.js) ----------
const post = (a, body) => php(a, { method: 'POST', body });
const editor = initAccountEdit({
  load: (ref) => php(`user&${typeof ref === 'number' ? 'id' : 'u'}=${encodeURIComponent(ref)}`),
  name: (u, name) => post('name', { id: u.id, name }),
  password: (u, password) => post('password', { id: u.id, password }),
  avatar: (u, avatar) => post('avatar', avatar === null ? { id: u.id } : { id: u.id, avatar }),
  bot: (u, bot) => post('bot', { id: u.id, bot }),
  keyCreate: (u, label) => post('key_create', { id: u.id, label }),
  keyRotate: (u, keyId) => post('key_rotate', { id: u.id, key_id: keyId }),
  keyRevoke: (u, keyId) => post('key_revoke', { id: u.id, key_id: keyId }),
}, {
  onChange(what, u) {
    if (u.username.toLowerCase() === me && what === 'avatar') {
      api.user.avatar = u.avatar;
      nav.render(api.user);
    }
  },
  extra: accountActions,
  onClose(changed) {
    if (!changed) return;
    if (loaded.has('users')) loaders.users();
    profile.refresh();
  },
});
/** id (Users table) or username (profile card, ?edit=). */
const openEdit = (ref) => editor.open(ref).catch(fail);

// ---------- settings ----------
function renderSettings(s) {
  const reg = s.registration_override === null ? 'default' : s.registration_override ? 'open' : 'closed';
  $(`input[name=reg][value=${reg}]`).prop('checked', true);
  $('#s-reg-env').text(s.registration_env ? 'open' : 'closed');
  $('#s-reg-now').text(s.registration ? 'open' : 'closed');
  $('#s-admins').html([...s.admins_env.map((a) => badge(`${a} (env)`, 'ok')), ...s.admins_granted.map((a) => badge(a, 'ok'))].join(' ') || '—');
}

const SETTINGS_COLS = '<tr class="s-cols"><th>Setting</th><th>Env</th><th>In use</th><th>Override</th></tr>';
/** Same column widths in both tables (table-layout: fixed takes them from here, not from a group row). */
const SETTINGS_COLGROUP = '<colgroup><col><col class="c-env"><col class="c-now"><col class="c-edit"></colgroup>';

/** Bot service settings: one row per env var, with its env value, the override and the value in use. */
function renderBotSettings(v) {
  let prevGroup = null;
  const rows = v.settings.map((d) => {
    const envText = d.kind === 'secret' ? (d.env_set ? 'set' : 'not set') : d.env_value ?? `unset (default ${d.default === '' ? 'none' : d.default})`;
    let now;
    let edit;
    if (d.kind === 'secret') {
      const src = d.override === 'set' ? 'set here' : d.override === 'off' ? 'off (here)' : d.env_set ? 'from env' : 'off';
      now = d.active ? `${badge('on', 'ok')} <span class="muted">${src}</span>` : `${badge('off')} <span class="muted">${src}</span>`;
      edit = `<input type="password" class="s-input" placeholder="New value (Enter to save)" autocomplete="off">
        ${d.key === 'mcp_token' ? btn('s-gen', 'sparkles', 'Generate a random token') : ''}${btn('s-off', 'ban', 'Turn off')}`;
    } else if (d.kind === 'bool') {
      now = `${d.value ? badge('on', 'ok') : badge('off')}${d.override !== null ? ` <span class="muted">overridden</span>` : ''}`;
      edit = `<label class="s-bool"><input type="checkbox" class="s-input"${(d.override ?? d.value) ? ' checked' : ''}> on</label>`;
    } else {
      now = `<b>${esc(d.value === '' ? '—' : d.value)}</b>${d.override !== null ? ` <span class="muted">overridden</span>` : ''}`;
      const val = d.override ?? '';
      edit = `<input class="s-input" ${d.kind === 'int' ? `type="number" min="${d.min}" max="${d.max}"` : ''} value="${esc(val)}" placeholder="${esc(d.kind === 'int' ? `${d.min}–${d.max}` : 'comma-separated')}">`;
    }
    const reset = d.override !== null ? btn('s-env', 'undo-2', 'Use env: drop the override') : '';
    const head = d.group && d.group !== prevGroup ? `<tr class="s-group"><th colspan="4">${esc(d.group)}</th></tr>${SETTINGS_COLS}` : '';
    prevGroup = d.group;
    const label = d.group === 'Fair play' ? d.label.replace(/^Fair play: /, '') : d.label;
    return `${head}<tr data-key="${d.key}" data-kind="${d.kind}"><td><code>${d.env}</code><br><span class="muted">${esc(label)}</span></td>
      <td class="muted">${esc(envText)}</td><td>${now}</td><td><div class="acts s-edit">${edit}${reset}</div></td></tr>`;
  });
  // Grouped settings repeat the column headers under each group header instead of one thead.
  const thead = v.settings[0]?.group ? '' : `<thead>${SETTINGS_COLS}</thead>`;
  $('#bot-settings').html(`${SETTINGS_COLGROUP}${thead}<tbody>${rows.join('')}</tbody>`);
  $('#bot-readonly').html(`${SETTINGS_COLGROUP}<thead>${SETTINGS_COLS}</thead><tbody>${v.readonly.map((r) => `<tr>
    <td><code>${r.env}</code><br><span class="muted">${esc(r.why)}</span></td><td class="muted">${esc(r.value || 'unset')}</td><td><b>${esc(r.value || '—')}</b></td>
    <td><div class="acts s-edit"><input class="s-input" value="${esc(r.value || '')}" disabled title="Set in the env, not here"></div></td></tr>`).join('')}</tbody>`);
}

async function saveBotSetting(key, value) {
  renderBotSettings(await bot('settings', { method: 'POST', body: { key, value } }));
  loaded.delete('overview');
}

$('#bot-settings').on('click', 'button[data-act]', async (e) => {
  const tr = e.currentTarget.closest('tr');
  const { key } = tr.dataset;
  const act = e.currentTarget.dataset.act;
  try {
    if (act === 's-env') return await saveBotSetting(key, null);
    if (act === 's-off') {
      if (!(await confirmDialog(`Turn ${key === 'mcp_token' ? 'the /mcp endpoint' : 'the default library key'} off, whatever the env says?`, { ok: 'Turn off' }))) return;
      return await saveBotSetting(key, '');
    }
    if (act === 's-gen') {
      const bytes = crypto.getRandomValues(new Uint8Array(32));
      const token = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      if (!(await confirmDialog('Replace the /mcp token with a new random one? MCP clients using the old token stop working.', { ok: 'Generate' }))) return;
      await saveBotSetting(key, token);
      showSecret('New MCP token', 'Shown once: put it in your MCP clients as "Authorization: Bearer <token>".', token);
      return;
    }
  } catch (err) {
    fail(err);
  }
});

// Overrides save as soon as they change: checkboxes on toggle, fields on Enter or when they lose focus.
// An emptied field drops the override (secrets: ignored; use Turn off).
$('#bot-settings').on('change', '.s-input', async (e) => {
  const input = e.currentTarget;
  const { key, kind } = input.closest('tr').dataset;
  try {
    if (kind === 'bool') return await saveBotSetting(key, input.checked);
    const raw = input.value.trim();
    if (raw === '') return kind === 'secret' ? undefined : await saveBotSetting(key, null);
    await saveBotSetting(key, kind === 'int' ? Number(raw) : raw);
  } catch (err) {
    fail(err);
    bot('settings').then(renderBotSettings, () => {}); // put the field back to what is stored
  }
});

function showSecret(title, help, value, link = null) {
  $('#token-title').text(title);
  $('#token-help').text(help);
  $('#token-text').val(value);
  $('#token-link').prop('hidden', !link).attr('href', link || null);
  document.getElementById('token-modal').showModal();
}

loaders.settings = async () => {
  try {
    const [s, b] = await Promise.all([php('settings'), bot('settings')]);
    renderSettings(s);
    renderBotSettings(b);
  } catch (e) {
    fail(e);
  }
};
$('input[name=reg]').on('change', async (e) => {
  const v = { default: null, open: true, closed: false }[e.currentTarget.value];
  try {
    renderSettings(await php('settings', { method: 'POST', body: { registration: v } }));
  } catch (err) {
    fail(err);
  }
});

// ---------- log ----------
loaders.log = async () => {
  let web;
  let botLog;
  try {
    [web, botLog] = await Promise.all([php('log&limit=500'), bot('log?limit=500')]);
  } catch (e) {
    return fail(e);
  }
  const rows = [...web.entries.map((e) => ({ ...e, src: 'web app' })), ...botLog.entries.map((e) => ({ ...e, src: 'bot service' }))].sort((a, b) => b.ts - a.ts);
  if (!tables.log) {
    tables.log = track('log', new DataTable('#audit-table', {
      data: [],
      ...tablePrefs('log', { pageLength: 25, order: [[0, 'desc']], columns: [
        { title: 'When', data: 'ts', render: (v, t) => (t === 'display' ? fmtDate(v) : v) },
        { title: 'Admin', data: 'admin', render: (v) => esc(v) },
        { title: 'Action', data: 'action', render: (v) => `<code>${esc(v)}</code>` },
        { title: 'Target', data: 'target', render: (v, t, r) => (r.action.startsWith('game.') && r.action !== 'game.delete' ? `<a href="${ROOT}?game=${esc(v)}" target="_blank" rel="noopener" class="mono">${esc(v)}</a>` : esc(v)) },
        { title: 'Detail', data: 'detail', render: (v) => esc(v) },
        { title: 'Where', data: 'src', render: (v) => `<span class="muted">${esc(v)}</span>` },
      ] }),
    }));
  }
  tables.log.clear().rows.add(rows).draw();
  const pad = (n) => String(n).padStart(2, '0');
  const time = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
  const $log = $('#server-log').html(botLog.server.map((l) => `<span class="lvl-${l.level}">${time(l.ts)} ${esc(l.text)}</span>`).join('\n') || 'No output yet.');
  $log.scrollTop($log[0].scrollHeight);
};
$('#l-reload').on('click', () => loaders.log());

function debounce(fn, ms) {
  let t;
  return (...a) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
}

// ---------- start ----------
hydrateIcons();
// Profile cards open here, over the admin page (any [data-user] element, and Profile in the account menu).
const profile = initProfile({
  onAvatarChange: () => nav.render(api.user),
  canEdit: () => true, // this page is for admins only
  onEdit: (user) => openEdit(user),
});
// Your own settings (the same dialog as on the board page), saved locally and to the account.
let settings = Settings.loadLocal();
Settings.apply(settings);
let settingsTimer = null;
const settingsUi = initSettingsUi({
  get: () => settings,
  engine: false,
  onChange(patch) {
    settings = Settings.sanitize({ ...settings, ...patch });
    Settings.apply(settings);
    Settings.saveLocal(settings);
    if (!api.user) return;
    clearTimeout(settingsTimer);
    settingsTimer = setTimeout(() => api.saveSettings(settings).catch((err) => settingsUi.message(`Settings not synced: ${err.message || err}`)), 500);
  },
});
const keys = initKeysSection();
// Shared navbar: Play / Stats are links into the main page; logging out goes back there.
const nav = initNav({
  onProfile: (u) => profile.open(u),
  onSettings() {
    keys.resetKey();
    settingsUi.open();
  },
  async onLogout() {
    await req('auth.php?a=logout', { method: 'POST', body: {} }).catch(() => {});
    location.href = './';
  },
});
(async () => {
  let who;
  try {
    who = await req('auth.php?a=me');
  } catch {
    who = null;
  }
  const user = who?.user;
  api.user = user || null; // profile.js: your own card lets you change the picture
  api.available = !!who;
  nav.render(user, !!who);
  keys.render();
  if (user?.settings && Object.keys(user.settings).length) {
    // The account's settings win, except the game-mode bits of this browser (as on the board page).
    settings = { ...Settings.sanitize(user.settings), ...Object.fromEntries(Settings.GAME_KEYS.map((k) => [k, settings[k]])) };
    Settings.apply(settings);
    Settings.saveLocal(settings);
  }
  if (!user?.admin) {
    $('#admin-denied').html(user
      ? `Signed in as <b>${esc(user.username)}</b>, which is not an admin. Admins are listed in <code>CHESS_ADMIN_USERS</code>.`
      : `Sign in with an admin account on the <a href="./">board</a> first.`).prop('hidden', false);
    return;
  }
  me = user.username.toLowerCase();
  prefs = await php('prefs').catch(() => ({}));
  applyFieldPrefs();
  $('#admin-app').prop('hidden', false);
  // ?edit=<username>: from Edit on a profile card on the main page.
  const edit = new URLSearchParams(location.search).get('edit');
  const start = location.hash.slice(1);
  showTab(edit ? 'users' : loaders[start] ? start : 'overview');
  if (edit) {
    history.replaceState(null, '', `${location.pathname}#users`);
    openEdit(edit);
  }
})();
