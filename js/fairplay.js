// Fair play in the game view, for admins only: per side the scan report (after the game) and what the server records
// while it runs (think time per move, leaving the tab), an on-demand live engine scan of an ongoing game (provisional,
// not stored), engine lookups (server Stockfish asked about a live position of the game through MCP analyze_position),
// review buttons, and optional marks in the move list.
// An admin who plays in an ongoing game sees nothing unless the game's fair_view rule is on (the server checks too).
import { api } from './api.js';
import { esc } from './util.js';
import { icon } from './icons.js';
import { confirmDialog, alertDialog } from './dialog.js';
import { profileLink } from './profile.js';

const API = new URL('../api/games/admin/', import.meta.url);
const MARKS_KEY = 'chess.fairplay.marks';
const OPEN_KEY = 'chess.fairplay.open';
const RECHECK_MS = 15_000; // while a scan is pending, or the game runs without new moves (tab-leaving reports)
const LIVE_RECHECK_MS = 2_000; // while a live scan runs

let data = null; // GET anticheat/<id> of the game shown
let shownFor = ''; // game id + ply + status the data belongs to
let fetchedAt = 0;
let busy = false;
let hooks = { rerenderMoves: () => {}, refresh: () => {} };
let lastServer = null;
let lastRemote = null;

async function req(path, { method = 'GET', body } = {}) {
  const res = await fetch(new URL(path, API), {
    method,
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { 'X-Requested-With': 'chess', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const d = await res.json().catch(() => null);
  if (!res.ok || !d) {
    const e = new Error(d?.message || `Request failed (${res.status})`);
    e.code = d?.error;
    throw e;
  }
  return d;
}

const marksOn = () => {
  try {
    return localStorage.getItem(MARKS_KEY) !== '0';
  } catch {
    return true;
  }
};

const panelOpen = () => {
  try {
    return localStorage.getItem(OPEN_KEY) !== '0';
  } catch {
    return true;
  }
};

function setOpen(open) {
  $('#fair-panel').toggleClass('collapsed', !open);
  $('#fair-toggle').attr('aria-expanded', String(open));
}

/** May the logged-in account see fair-play data of this game now? */
function allowed(s, remote) {
  if (!api.user?.admin || !remote || !s) return false;
  if (s.status !== 'ongoing' || s.fair_view) return true;
  const me = api.user.username.toLowerCase();
  const plays = !!remote.side || ['white', 'black'].some((c) => s.players?.[c]?.user?.toLowerCase() === me);
  return !plays;
}

const firstMover = (s) => ((s.start_fen || '').split(' ')[1] === 'b' ? 'b' : 'w');
/** Side ('w'/'b') that played ply p (1-based, counted from the start position). */
const moverOf = (s, p) => ((p - 1) % 2 === 0 ? firstMover(s) : firstMover(s) === 'w' ? 'b' : 'w');
const secs = (ms) => (ms >= 60_000 ? `${Math.floor(ms / 60_000)}m${String(Math.round((ms % 60_000) / 1000)).padStart(2, '0')}` : `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`);
const pct = (x) => (x == null ? '—' : `${Math.round(x * 100)}%`);

/** Think times of one side, without its first move (that one includes waiting for the opponent to join). */
function sideTimes(s, c) {
  const lv = data.live;
  const own = lv.times.map((ms, k) => ({ ply: lv.start_ply + k + 1, ms })).filter((t) => moverOf(s, t.ply) === c).slice(1).map((t) => t.ms);
  if (!own.length) return null;
  const mean = own.reduce((a, b) => a + b, 0) / own.length;
  const sd = Math.sqrt(own.reduce((a, b) => a + (b - mean) ** 2, 0) / own.length);
  return { n: own.length, mean, cv: mean > 0 ? sd / mean : null };
}

const badge = (text, cls = '', title = '') => `<span class="fp-badge ${cls}"${title ? ` title="${esc(title)}"` : ''}>${esc(text)}</span>`;
const btn = (act, ic, title, side) => `<button type="button" class="fp-btn" data-fp="${act}" data-side="${side}" title="${esc(title)}" aria-label="${esc(title)}">${icon(ic)}</button>`;
/** One label + value row; cls colours the value (ok / warn / bad). */
const stat = (label, value, cls = '', title = '') => `<dt>${esc(label)}</dt><dd class="${cls}"${title ? ` title="${esc(title)}"` : ''}>${value}</dd>`;

// Colours only say where to look, not that something is wrong.
const tabCls = (f) => (!f.blurs ? 'ok' : f.blurs >= 10 || f.away_ms >= 60_000 ? 'bad' : 'warn');
const spreadCls = (t) => (t.cv != null && t.n >= 8 && t.cv < 0.3 ? 'warn' : '');
const top1Cls = (x) => (x == null ? '' : x >= 0.7 ? 'bad' : x >= 0.55 ? 'warn' : 'ok');
const acplCls = (x) => (x == null ? '' : x <= 10 ? 'bad' : x <= 20 ? 'warn' : 'ok');

/** Engine lookups (MCP analyze_position on the live position) made while this side was to move. */
const sideLookups = (side) => (data.lookups || []).filter((l) => l.side === side);
const lookupWho = (l) => (l.user ? `@${l.user}${l.own ? ' (this side)' : ''}` : `no account, ${l.ip || '?'}`);

/** Report of a side: the stored scan, or while the game runs the live scan. */
function report(side) {
  return data.sides.find((x) => x.side === side) || data.live.scan?.sides?.find((x) => x.side === side) || null;
}

function sideHtml(s, side) {
  const c = side[0];
  const p = s.players?.[side] || {};
  const r = report(side);
  const t = sideTimes(s, c);
  const f = data.live.focus[side];
  const me = api.user?.username?.toLowerCase();
  const name = p.user
    ? `<a class="fp-name" href="${esc(profileLink(p.user))}" data-user="${esc(p.user)}" title="${esc(p.user)}: view profile">@${esc(p.user)}</a>`
    : `<span class="fp-name">${esc(p.name || (p.engine ? 'Stockfish' : side))}</span>`;
  const role = p.engine ? badge('Stockfish', 'role')
    : p.bot ? badge('bot account', 'role')
    : !p.user ? badge('guest', 'role')
    : p.user.toLowerCase() === me ? badge('you', 'role me') : '';
  let verdict = '';
  const rows = [];
  let foot = '';
  if (r?.live) {
    const ls = data.live.scan;
    verdict = badge(`live · to ply ${ls.ply}`, '', 'Live scan of the game so far: provisional, not stored, never flags');
    verdict += r.score != null
      ? ` ${badge(`score ${r.score}`, r.score >= 75 ? 'bad' : r.score >= 50 ? 'warn' : 'ok', 'Provisional score (0–100)')}`
      : ` ${badge('too few moves to score', '', r.error || '')}`;
    if (r.engine?.moves_scored) {
      rows.push(stat('Engine top 1', pct(r.engine.top1), top1Cls(r.engine.top1), 'Moves that were Stockfish’s first choice'));
      rows.push(stat('Engine top 3', pct(r.engine.top3)));
      rows.push(stat('ACPL', `${r.engine.acpl ?? '—'} <span class="muted">over ${r.engine.moves_scored} moves</span>`, acplCls(r.engine.acpl), 'Average centipawn loss: lower is closer to the engine'));
    }
  } else if (r?.status === 'done') {
    verdict = badge(`score ${r.score}`, r.flagged ? 'bad' : r.score >= 50 ? 'warn' : 'ok', r.flagged ? 'Flagged for review' : 'Scan score (0–100)');
    if (r.review) verdict += ` ${badge(r.review, r.review === 'confirmed' ? 'bad' : 'ok')}`;
    if (r.engine) {
      rows.push(stat('Engine top 1', pct(r.engine.top1), top1Cls(r.engine.top1), 'Moves that were Stockfish’s first choice'));
      rows.push(stat('Engine top 3', pct(r.engine.top3)));
      rows.push(stat('ACPL', `${r.engine.acpl ?? '—'} <span class="muted">over ${r.engine.moves_scored} moves</span>`, acplCls(r.engine.acpl), 'Average centipawn loss: lower is closer to the engine'));
    }
    if (r.note) foot = `Note${r.reviewer ? ` by ${esc(r.reviewer)}` : ''}: ${esc(r.note)}`;
  } else if (r) {
    const st = { pending: 'waiting', skipped: 'skipped', error: 'failed' }[r.status] || r.status;
    verdict = badge(`scan ${st}`, r.status === 'error' ? 'bad' : '', r.error || '');
    if (r.error) foot = r.status === 'skipped' ? `Not scored: ${esc(r.error)}` : esc(r.error);
  } else if (s.status === 'ongoing') {
    if (!p.engine && !p.bot) foot = 'Stored engine scan once the game ends; “Scan now” scans it so far';
  } else if (!p.engine && !p.bot) {
    foot = 'No scan (aborted, Stockfish help allowed, or fair play off)';
  }
  if (!p.engine) {
    rows.push(t
      ? stat('Think time', `${secs(t.mean)} avg <span class="muted">over ${t.n} moves</span>`)
      : stat('Think time', '<span class="muted">none yet</span>'));
    if (t) rows.push(stat('Spread', t.cv == null ? '—' : t.cv.toFixed(2), spreadCls(t), 'Variation of think times: very even times (low spread) can point to an engine'));
    const lk = sideLookups(side);
    const followed = lk.filter((l) => l.followed).length;
    // Red when the side itself (or someone without an account) asked; amber when another account looked at the game.
    const lkCls = !lk.length ? 'ok' : lk.some((l) => l.own || !l.user) ? 'bad' : 'warn';
    rows.push(stat('Engine lookups', lk.length ? `${lk.length}× <span class="muted">· ${followed} played</span>` : '0', lkCls,
      lk.length
        ? lk.map((l) => `Ply ${l.ply + 1}: asked by ${lookupWho(l)}, engine ${l.best || '?'}, ${l.taken_back ? 'position later taken back' : l.played == null ? 'not played yet' : `played ${l.played}`}`).join('\n')
        : 'Server Stockfish (MCP analyze_position) asked about this side’s position while it was to move'));
    rows.push(stat('Left the tab', `${f.blurs}×${f.away_ms ? ` <span class="muted">· ${secs(f.away_ms)} away</span>` : ''}`, tabCls(f), 'Times this side left the tab while on move, and for how long'));
  }
  const acts = [];
  if (s.status !== 'ongoing' && !p.engine) {
    if (r?.status === 'done') {
      if (r.review !== 'cleared') acts.push(btn('clear', 'check', 'Clear: nothing wrong', side));
      if (r.review !== 'confirmed') acts.push(btn('confirm', 'flag', 'Confirm: engine help', side));
      if (r.review) acts.push(btn('reopen', 'undo-2', 'Open the review again', side));
    }
    if (r) acts.push(btn('scan', 'rotate-ccw', 'Scan again', side));
  }
  return `<li class="fp-side ${side}"><div class="fp-head"><img class="side-king" src="${esc(kingUrl(c))}" alt="">`
    + `<span class="fp-who"><span class="fp-color">${side === 'white' ? 'White' : 'Black'}</span>${name}${role}</span>`
    + '</div>'
    + (verdict || acts.length ? `<div class="fp-verdict">${verdict}<span class="fp-acts">${acts.join('')}</span></div>` : '')
    + (rows.length ? `<dl class="fp-stats">${rows.join('')}</dl>` : '')
    + (foot ? `<div class="fp-foot">${foot}</div>` : '')
    + '</li>';
}

let kingUrl = () => '';

function render() {
  const s = lastServer;
  const show = !!data && !!s && data.game_id === s.game_id;
  $('#fair-panel').prop('hidden', !show);
  if (!show) return;
  $('#fair-sides').html(['white', 'black'].map((side) => sideHtml(s, side)).join(''));
  const over = s.status !== 'ongoing';
  $('#fair-void').prop('hidden', !over || s.voided);
  const ls = over ? null : data.live.scan;
  const running = ls?.status === 'running';
  $('#fair-live').prop('hidden', over).prop('disabled', running)
    .find('span').text(running ? 'Scanning…' : ls ? 'Update' : 'Scan now');
  let liveNote = '';
  if (ls?.status === 'error') liveNote = ` Live scan failed: ${esc(ls.error || 'error')}.`;
  else if (ls?.status === 'done') liveNote = ` Live scan to ply ${ls.ply}${ls.behind ? `, ${ls.behind} ply(s) behind` : ''}: provisional, not stored.`;
  $('#fair-marks').prop('checked', marksOn());
  $('#fair-note').html(s.status === 'ongoing'
    ? (s.fair_view ? 'Live: think times and leaving the tab. This game lets admins who play in it see this.' : 'Live: think times and leaving the tab.') + liveNote
    : 'A score only says where to look: strong players can score high in short or one-sided games.');
}

async function load(id) {
  if (busy) return;
  busy = true;
  try {
    data = await req(`anticheat/${id}`);
  } catch (e) {
    data = null;
    if (e.code !== 'fair_view_off' && e.code !== 'not_admin') console.warn('fair play:', e.message);
  } finally {
    busy = false;
    fetchedAt = Date.now();
  }
  render();
  hooks.rerenderMoves();
}

/** Reload while a live scan runs (game updates only come on moves). */
function pollLive(id) {
  setTimeout(async () => {
    if (lastServer?.game_id !== id || data?.game_id !== id || data.live.scan?.status !== 'running') return;
    await load(id);
    pollLive(id);
  }, LIVE_RECHECK_MS);
}

/** Call on every update of the online game (remote = the board's online game, or null). */
export function fairUpdate(remote) {
  lastRemote = remote;
  const s = remote?.server;
  lastServer = s || null;
  if (!allowed(s, remote)) {
    const had = !!data;
    data = null;
    shownFor = '';
    $('#fair-panel').prop('hidden', true);
    if (had) hooks.rerenderMoves();
    return;
  }
  const key = `${s.game_id}:${s.ply}:${s.status}:${s.voided}`;
  const pending = data?.sides?.some((r) => r.status === 'pending') || (s.status !== 'ongoing' && data && !data.sides.length && Date.now() - s.last_move_at < 120_000);
  const scanning = s.status === 'ongoing' && data?.live?.scan?.status === 'running';
  const stale = (pending || s.status === 'ongoing') && Date.now() - fetchedAt > (scanning ? LIVE_RECHECK_MS : RECHECK_MS);
  if (key !== shownFor || stale) {
    shownFor = key;
    load(s.game_id);
  } else render();
}

/** Extra class, title and HTML for a move-list button at this ply (1-based), when marks are on. */
export function fairMark(ply) {
  if (!data || !lastServer || data.game_id !== lastServer.game_id || !marksOn()) return null;
  const lv = data.live;
  const ms = lv.times[ply - lv.start_ply - 1];
  const side = moverOf(lastServer, ply) === 'w' ? 'white' : 'black';
  const m = report(side)?.moves?.find((x) => x.ply === ply);
  const lk = (data.lookups || []).filter((l) => l.ply === ply - 1 && !l.taken_back);
  const cls = (m ? (m.rank === 1 ? ' fp-r1' : m.rank ? ' fp-r23' : ' fp-r0') : '') + (lk.length ? ' fp-lk' : '');
  const title = [lk.length && `Engine lookup before this move by ${lk.map(lookupWho).join(', ')} (engine: ${lk.map((l) => l.best || '?').join(', ')})`,
    ms != null && `Think time ${secs(ms)}`, m && (m.rank ? `engine choice #${m.rank}` : 'not in the engine’s top 3'), m && `lost ${m.loss} cp`].filter(Boolean).join(', ');
  if (ms == null && !m && !lk.length) return null;
  return { cls: ` fp${cls}`, title, html: ms != null ? `<span class="fp-t">${secs(ms)}</span>` : '' };
}

/** hooks: { rerenderMoves(), kingUrl(c) } */
export function initFairPlay(h) {
  hooks = { ...hooks, ...h };
  if (h.kingUrl) kingUrl = h.kingUrl;
  setOpen(panelOpen());
  $('#fair-toggle').on('click', () => {
    const open = $('#fair-panel').hasClass('collapsed');
    setOpen(open);
    try {
      localStorage.setItem(OPEN_KEY, open ? '1' : '0');
    } catch { /* private mode: this page only */ }
  });
  $('#fair-marks').on('change', (e) => {
    try {
      localStorage.setItem(MARKS_KEY, e.target.checked ? '1' : '0');
    } catch { /* private mode: this page only */ }
    hooks.rerenderMoves();
  });
  $('#fair-sides').on('click', 'button[data-fp]', async (e) => {
    const { fp, side } = e.currentTarget.dataset;
    const id = lastServer?.game_id;
    if (!id) return;
    try {
      if (fp === 'scan') await req(`anticheat/${id}/scan`, { method: 'POST', body: {} });
      else await req(`anticheat/${id}/review`, { method: 'POST', body: { side, review: { clear: 'cleared', confirm: 'confirmed', reopen: null }[fp] } });
      await load(id);
    } catch (err) {
      alertDialog(err.message);
    }
  });
  $('#fair-live').on('click', async () => {
    const id = lastServer?.game_id;
    if (!id) return;
    try {
      data = await req(`anticheat/${id}/live`, { method: 'POST', body: {} });
      fetchedAt = Date.now();
      render();
      pollLive(id);
    } catch (err) {
      alertDialog(err.message);
    }
  });
  $('#fair-void').on('click', async () => {
    const id = lastServer?.game_id;
    if (!id || !(await confirmDialog(`Void game ${id}? It stays on record but no longer counts for ratings and stats.`, { ok: 'Void' }))) return;
    try {
      await req(`games/${id}/void`, { method: 'POST', body: { voided: true } });
      lastServer = { ...lastServer, voided: true };
      render();
      hooks.refresh?.(lastRemote);
    } catch (err) {
      alertDialog(err.message);
    }
  });
}
