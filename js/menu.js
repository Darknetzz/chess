// Main menu: a landing screen over the board with the main actions, your rating, your ongoing online games and unfinished local ones,
// the leaderboard (overall / vs players / vs Stockfish), games being played right now and the latest results.
/* global $ */
import { api } from './api.js';
import { botApi, netStore, gameLink } from './botgame.js';
import { avatarHtml, playerHtml, kindOfName, seats, localUser } from './avatar.js';
import { esc, endText, ratedText, ratingHtml, rankHtml } from './util.js';
import { setButton } from './icons.js';
import { gameTable } from './gametable.js';

const LADDERS = [
  ['overall', 'Overall'],
  ['players', 'vs players'],
  ['stockfish', 'vs Stockfish'],
  ['bots', 'Bots'], // shown only once you have a rating there
];
const REFRESH_MS = 20_000;

const pname = (p, side) => ({ name: p.name || p.user || (side === 'white' ? 'White' : 'Black'), user: p.user, bot: !!p.bot, kind: p.engine ? 'engine' : p.name === 'Bot' ? 'bot' : null });
const vs = (g) => {
  const { w, b } = seats(pname(g.players.white, 'white'), pname(g.players.black, 'black'));
  return `${playerHtml({ ...w, side: 'w' })} <span class="muted">vs</span> ${playerHtml({ ...b, side: 'b' })}`;
};
const tc = (g) => (g.clock ? `${+(g.clock.initial_ms / 60000).toFixed(2)}+${+(g.clock.increment_ms / 1000).toFixed(1)}` : `${Math.round(g.move_time_ms / 1000)}s/move`);
const moveNo = (ply) => (ply ? `move ${Math.ceil(ply / 2)}` : 'not started');

function ago(ms) {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(ms).toLocaleDateString([], { dateStyle: 'medium' });
}

/**
 * @param {object} opts
 *   canContinue()  -> true when there is a game on the board worth going back to
 *   unfinished()   -> unfinished local games (saved records), not the one on the board
 *   onResume(rec)  -> put one of those back on the board
 *   onNewGame(), onLibrary(), onSettings(), onLogin()
 */
export function initMenu({ canContinue, unfinished, onResume, onNewGame, onLibrary, onSettings, onLogin }) {
  const $menu = $('#menu');
  let ladder = 'overall';
  let timer = null;
  let seq = 0; // drops answers of an older refresh

  const isOpen = () => !$menu.prop('hidden');

  function renderMe(stats) {
    const u = api.user;
    if (!u) {
      $('#menu-me').html(`<div class="me-guest"><p>Log in to get a rating and a place on the leaderboard.</p>
        <button type="button" class="menu-login">Log in or register</button></div>`);
      return;
    }
    const head = `<div class="me-head">${avatarHtml({ name: u.username, user: u.username }, 'lg')}
      <div><div class="me-name" data-user="${esc(u.username)}">${esc(u.username)}</div>`;
    if (!stats) {
      $('#menu-me').html(`${head}<div class="muted">${stats === null ? 'Loading…' : 'Statistics are not available right now.'}</div></div></div>`);
      return;
    }
    const t = stats.total;
    const cells = LADDERS.filter(([k]) => k !== 'bots' || stats.ratings?.bots).map(([k, label]) => {
      const r = stats.ratings?.[k];
      return `<div class="me-rating"><span class="muted">${label}</span><b>${r ? r.rating : '–'}</b><span class="muted">${r ? `#${r.rank} of ${r.of}` : 'unrated'}</span></div>`;
    }).join('');
    $('#menu-me').html(`${head}<div class="muted">${t.games} game${t.games === 1 ? '' : 's'} · ${t.wins} won · ${t.draws} drawn · ${t.losses} lost</div></div></div>
      <div class="me-ratings">${cells}</div>`);
  }

  /** " · Casual", " · Unrated (guest)"… for games that don't count (ranked is the default, so it goes unsaid). */
  const casual = (g) => {
    const t = ratedText(g);
    return t === 'Ranked' ? '' : ` · ${esc(t)}`;
  };

  const side = (name, user, c) => playerHtml({ name: name || '?', user: localUser(name, user, api.user), kind: kindOfName(name), side: c });
  const names = (g) => ['white', 'black'].map((k) => [g.players[k].name, g.players[k].user]).flat().filter(Boolean).join(' ');
  const yourMove = (r) => r.net && r.g.turn === r.g.you;

  // Your games: online games (yours to move first) then unfinished local ones, as { net, g }.
  const mine = gameTable('#menu-mine', {
    empty: 'No games.',
    filters: [
      ['', 'All', null],
      ['turn', 'Your move', yourMove],
      ['net', 'Online', (r) => r.net],
      ['local', 'Local', (r) => !r.net],
    ],
    search: (r) => (r.net ? names(r.g) : [r.g.white, r.g.black, r.g.whiteUser, r.g.blackUser].filter(Boolean).join(' ')),
    row: (r) => {
      const g = r.g;
      if (!r.net) {
        return `<div class="game-row">
        <div class="game-info"><div class="game-players">${side(g.white, g.whiteUser, 'w')} <span class="muted">vs</span> ${side(g.black, g.blackUser, 'b')}</div>
          <div class="game-sub muted">${g.mode === 'free' ? 'Analysis board' : 'Local game'} · ${esc(moveNo(g.moves.length))} · ${esc(ago((g.updatedAt || g.createdAt) * 1000))}</div></div>
        <div class="game-actions"><button type="button" data-resume>Resume</button></div>
      </div>`;
      }
      const turn = yourMove(r);
      return `<div class="game-row${turn ? ' current' : ''}">
        <div class="game-info"><div class="game-players">${vs(g)}${turn ? '<span class="badge o-win">Your move</span>' : ''}</div>
          <div class="game-sub muted">You play ${esc(g.you)} · ${esc(tc(g))}${casual(g)} · ${esc(moveNo(g.ply))} · ${esc(ago(g.last_move_at || g.created_at))}</div></div>
        <div class="game-actions"><a class="btn" href="?game=${encodeURIComponent(g.game_id)}">Resume</a></div>
      </div>`;
    },
  });

  function renderMine(games, local) {
    games = games || [];
    local = local || [];
    $('#menu-mine-box').prop('hidden', !games.length && !local.length);
    const net = games.map((g) => ({ net: true, g }));
    mine.update([...net.filter(yourMove), ...net.filter((r) => !yourMove(r)), ...local.map((g) => ({ net: false, g }))]);
  }

  function renderBoard(data) {
    if (!data) return $('#menu-board').html('<p class="muted">The leaderboard is not available right now.</p>');
    if (!data.players.length) {
      const how = { stockfish: 'Beat Stockfish while logged in', bots: 'Play a ranked game against a bot account (or run one)' }[ladder] || 'Play a ranked game while logged in';
      return $('#menu-board').html(`<p class="muted">Nobody is rated here yet. ${how} to get on the board.</p>`);
    }
    const me = api.user?.username.toLowerCase();
    $('#menu-board').html(`<table class="profile-table board-table">
      <thead><tr><th>#</th><th>Player</th><th title="Elo rating">Rating</th><th>Games</th><th title="Won / drawn / lost">W/D/L</th></tr></thead>
      <tbody>${data.players.map((p) => `<tr${p.user.toLowerCase() === me ? ' class="me"' : ''}>
        <td>${rankHtml(p.rank)}</td><th>${playerHtml({ name: p.user, user: p.user, bot: p.bot })}</th><td>${ratingHtml(p.rating)}</td><td>${p.games}</td>
        <td>${p.wins}/${p.draws}/${p.losses}</td></tr>`).join('')}</tbody>
    </table>`);
  }

  // Live games list idle ones too: say when a game hasn't started or a side is away.
  function presence(g) {
    if (!g.connected) return '';
    const away = ['white', 'black'].filter((s) => !g.connected[s]);
    if (!g.joined) return ' · waiting to start';
    if (away.length === 2) return ' · both away';
    return away.length ? ` · ${esc(g.players[away[0]].name || away[0])} away` : '';
  }

  const live = gameTable('#menu-live', {
    empty: 'No games right now.',
    search: names,
    row: (g) => `<div class="game-row">
      <div class="game-info"><div class="game-players">${vs(g)}</div>
        <div class="game-sub muted">${esc(tc(g))}${casual(g)} · ${esc(moveNo(g.ply))}${presence(g)}</div></div>
      <div class="game-actions"><a class="btn" href="${esc(gameLink(g.game_id))}">Watch</a></div>
    </div>`,
  });

  function renderLive(data) {
    live.update(data?.games || [], data ? undefined : 'Not available right now.');
  }

  // The logged-in player's side in a finished game, and whether they won it.
  const meIn = (g) => {
    const me = api.user?.username.toLowerCase();
    return me ? ['white', 'black'].find((k) => g.players[k].user?.toLowerCase() === me) || null : null;
  };
  const winner = (g) => (g.result === '1-0' ? 'white' : g.result === '0-1' ? 'black' : null);
  const recent = gameTable('#menu-recent', {
    empty: 'No finished games yet.',
    filters: [
      ['', 'All', null],
      ['mine', 'My games', (g) => !!meIn(g)],
      ['won', 'Won', (g) => !!meIn(g) && winner(g) === meIn(g)],
      ['lost', 'Lost', (g) => !!meIn(g) && !!winner(g) && winner(g) !== meIn(g)],
      ['draw', 'Draws', (g) => g.result === '1/2-1/2'],
      ['bots', 'Bot games', (g) => !!(g.players.white.bot || g.players.black.bot)],
    ],
    search: names,
    row: (g) => {
      const res = g.result === '1-0' ? '1–0' : g.result === '0-1' ? '0–1' : g.result === '1/2-1/2' ? '½–½' : '*';
      // Tint the row as a win or loss for the logged-in player; others' games and draws stay plain.
      const mine = meIn(g);
      const won = mine && winner(g);
      const cls = !mine || !won ? '' : won === mine ? ' won' : ' lost';
      return `<div class="game-row${cls}">
        <div class="game-info"><div class="game-players">${vs(g)}<span class="badge r${esc(g.result.replace(/\D/g, ''))}">${res}</span></div>
          <div class="game-sub muted">${esc(endText(g.status, g.reason))}${casual(g)} · ${esc(moveNo(g.ply))} · ${esc(ago(g.last_move_at || g.created_at))}</div></div>
        <div class="game-actions"><a class="btn" href="${esc(gameLink(g.game_id))}">View</a></div>
      </div>`;
    },
  });

  function renderRecent(data) {
    recent.update(data?.games || [], data ? undefined : 'Not available right now.');
  }

  async function loadBoard() {
    const n = ++seq;
    $('#menu-tabs button').each((_, b) => b.setAttribute('aria-selected', String(b.dataset.ladder === ladder)));
    const data = await botApi.leaderboard(ladder).catch(() => null);
    if (n === seq) renderBoard(data);
  }

  async function refresh() {
    const user = api.user?.username;
    const tokens = netStore.tokens();
    if (user) renderMe(null);
    else renderMe();
    const [stats, mineR, localR, liveR, recentR] = await Promise.all([
      user ? botApi.stats(user).catch(() => undefined) : Promise.resolve(),
      tokens.length ? botApi.mine(tokens).catch(() => null) : Promise.resolve(null),
      unfinished().catch(() => []),
      botApi.live().catch(() => null),
      botApi.recent(50).catch(() => null),
      loadBoard(),
    ]);
    if (!isOpen()) return;
    if (user && api.user?.username === user) renderMe(stats);
    renderMine(mineR?.games, localR);
    renderLive(liveR);
    renderRecent(recentR);
  }

  // While the menu covers an online game the address bar shows the plain home URL, so a reload stays on the menu
  // (the game is still under "My games"); going back to the board puts the game link back.
  let gameUrl = null;

  function open() {
    if (new URLSearchParams(location.search).has('game')) {
      gameUrl = location.pathname + location.search;
      history.replaceState(null, '', location.pathname);
    }
    setButton($('#menu-continue'), null, canContinue() ? 'Continue game' : 'Go to the board');
    $menu.prop('hidden', false);
    document.body.classList.add('menu-open');
    refresh();
    clearInterval(timer);
    timer = setInterval(() => document.visibilityState === 'visible' && refresh(), REFRESH_MS);
    $menu.find('.menu-actions button:not([hidden])').first().trigger('focus');
  }

  function close() {
    if (gameUrl) history.replaceState(null, '', gameUrl);
    gameUrl = null;
    $menu.prop('hidden', true);
    document.body.classList.remove('menu-open');
    clearInterval(timer);
    timer = null;
  }

  $('#menu-continue').on('click', close);
  $('#menu-new').on('click', () => (close(), onNewGame()));
  $('#menu-games').on('click', () => onLibrary());
  $('#menu-mine').on('click', 'button[data-resume]', (e) => {
    const r = mine.record(e.currentTarget);
    if (!r || r.net) return;
    close();
    onResume(r.g);
  });
  $('#menu-settings').on('click', () => onSettings());
  $menu.on('click', '.menu-login', () => onLogin());
  $('#menu-tabs').on('click', 'button', (e) => {
    ladder = e.currentTarget.dataset.ladder;
    loadBoard();
  });
  $(document).on('keydown', (e) => {
    if (!isOpen() || e.key !== 'Escape' || $('dialog[open]').length || e.target.closest?.('input, textarea, select')) return;
    e.preventDefault();
    close();
  });

  return { open, close, isOpen, refresh };
}
