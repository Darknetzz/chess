// Full-page player profile (?player=<name>&full): the profile's head, ratings and stats, and every finished game
// of the account in a table that sorts by any column and filters by result, colour, opponent and ranked / casual.
/* global $, DataTable */
import { api } from './api.js';
import { botApi } from './botgame.js';
import { avatarHtml, playerHtml, noteAvatar } from './avatar.js';
import { esc, endText, ratedText, USERNAME_RE } from './util.js';
import { kingImg, OUTCOME, opponentOf, statsTableHtml, profileLink } from './profile.js';

const LADDERS = [['overall', 'Overall'], ['players', 'vs players'], ['stockfish', 'vs Stockfish'], ['bots', 'Bots']];
const KIND = { players: 'Player', bots: 'Bot', stockfish: 'Stockfish', others: 'Guest' };
// [id, label, [[value, option, test(game)], …]]: the first option of each shows everything.
const FILTERS = [
  ['outcome', 'Result', [['', 'All results'], ['win', 'Won'], ['draw', 'Drawn'], ['loss', 'Lost']], (g, v) => g.outcome === v],
  ['color', 'Colour', [['', 'Both colours'], ['white', 'As White'], ['black', 'As Black']], (g, v) => g.color === v],
  ['kind', 'Opponent', [['', 'All opponents'], ['players', 'vs players'], ['bots', 'vs bots'], ['stockfish', 'vs Stockfish'], ['others', 'vs guests']], (g, v) => g.kind === v],
  ['rated', 'Ranked', [['', 'Ranked and casual'], ['1', 'Ranked'], ['0', 'Casual']], (g, v) => g.rated === (v === '1')],
];
const RANK = { win: 2, draw: 1, loss: 0 };

/**
 * @param {object} opts
 *   onOpen()  -> the page is about to show (close what it covers)
 */
export function initPlayerPage({ onOpen } = {}) {
  const $page = $('#player-page');
  let shown = null;
  let returnUrl = null; // the address bar before the page opened, put back on close
  const picked = {}; // filter id -> value

  const $filters = $(`<div class="pp-filters">${FILTERS.map(([id, label, opts]) => `<select class="dt-input" data-f="${id}" aria-label="${esc(label)}">${opts.map(([v, t]) => `<option value="${v}">${esc(t)}</option>`).join('')}</select>`).join('')}</div>`);
  const date = (ms) => new Date(ms).toLocaleDateString([], { dateStyle: 'medium' });
  const time = (ms) => new Date(ms).toLocaleTimeString([], { timeStyle: 'short' });
  const table = new DataTable('#pp-games', {
    data: [],
    order: [[0, 'desc']],
    pageLength: 25,
    lengthMenu: [25, 50, 100, 250],
    autoWidth: false,
    deferRender: true,
    columns: [
      { title: 'Date', data: 'at', className: 'dt-left', render: (v, t) => (t === 'display' ? `${esc(date(v))}<span class="pp-time"> ${esc(time(v))}</span>` : t === 'filter' ? date(v) : v) },
      { title: 'Result', data: 'outcome', render: (v, t) => (t === 'display' ? `<span class="badge o-${esc(v)}">${OUTCOME[v] || esc(v)}</span>` : t === 'sort' ? RANK[v] : OUTCOME[v] || v) },
      { title: 'As', data: 'color', className: 'dt-center', render: (v, t) => (t === 'display' ? kingImg(v) : v) },
      { title: 'Opponent', data: null, render: (v, t, g) => (t === 'display' ? playerHtml(opponentOf(g)) : opponentOf(g).name.toLowerCase()) },
      { title: 'Type', data: 'kind', className: 'pp-opt', render: (v) => KIND[v] || v },
      { title: 'Ranked', data: null, render: (v, t, g) => esc(ratedText(g)) },
      { title: 'Ending', data: null, className: 'pp-opt', render: (v, t, g) => esc(endText(g.status, g.reason)) },
      { title: 'Moves', data: 'ply', className: 'dt-right pp-opt', render: (p, t) => (p == null ? (t === 'sort' ? -1 : '') : Math.ceil(p / 2)) },
      { title: '', data: 'game_id', orderable: false, searchable: false, className: 'dt-right', render: (id) => `<a class="btn pp-btn" href="./?game=${encodeURIComponent(id)}">View</a>` },
    ],
    layout: {
      topStart: 'search',
      topEnd: () => $filters[0],
      bottomStart: ['info', 'pageLength'],
      bottomEnd: 'paging',
    },
    language: { search: '', searchPlaceholder: 'Search games', emptyTable: 'No games yet.', zeroRecords: 'No games match.', info: '_START_–_END_ of _TOTAL_', infoEmpty: '', infoFiltered: '(of _MAX_)', lengthMenu: '_MENU_ per page' },
    createdRow: (row, g) => row.classList.add(`o-${g.outcome}`),
  });
  $(table.table().container()).addClass('pp-dt');
  table.search.fixed('filters', (s, g) => FILTERS.every(([id, , , test]) => !picked[id] || test(g, picked[id])));
  $filters.on('change', 'select', (e) => {
    picked[e.currentTarget.dataset.f] = e.currentTarget.value;
    table.draw();
  });

  const isOpen = () => !$page.prop('hidden');
  const msg = (text) => $('#pp-msg').text(text);

  function renderHead(p) {
    $('#pp-avatar').html(avatarHtml({ name: p.username, user: p.username }, 'xl', false));
    $('#pp-name').html(`${esc(p.name || p.username)}${p.bot ? ' <span class="badge bot-badge" title="Bot account: a program plays it">Bot</span>' : ''}`);
    $('#pp-user').text(p.name && p.name !== p.username ? p.username : '');
    $('#pp-since').text(p.createdAt ? `Member since ${new Date(p.createdAt * 1000).toLocaleDateString([], { dateStyle: 'medium' })}` : '');
  }

  function renderStats(s) {
    if (!s) {
      $('#pp-ratings').html('');
      $('#pp-stats').html('<p class="muted">Statistics are not available right now.</p>');
      return;
    }
    $('#pp-ratings').html(LADDERS.filter(([k]) => k !== 'bots' || s.ratings?.bots).map(([k, label]) => {
      const r = s.ratings?.[k];
      return `<div class="me-rating"><span class="muted">${label}</span><b>${r ? r.rating : '–'}</b><span class="muted">${r ? `#${r.rank} of ${r.of} · peak ${r.peak}` : 'unrated'}</span></div>`;
    }).join(''));
    $('#pp-stats').html(statsTableHtml(s));
  }

  function renderGames(h) {
    table.settings()[0].language.emptyTable = h ? 'No games yet.' : 'The games are not available right now.';
    table.clear().rows.add(h?.games || []).draw();
    $('#pp-count').text(h ? `(${h.total}${h.games.length < h.total ? `, latest ${h.games.length} shown` : ''})` : '');
  }

  async function open(user) {
    if (!USERNAME_RE.test(user || '')) return;
    onOpen?.();
    shown = user;
    if (!isOpen()) returnUrl = location.pathname + location.search + location.hash;
    history.replaceState(null, '', profileLink(user, true));
    msg('');
    renderHead({ username: user });
    $('#pp-ratings').html('');
    $('#pp-stats').html('<p class="muted">Loading…</p>');
    $('#pp-count').text('');
    table.clear().draw();
    $page.prop('hidden', false).scrollTop(0);
    document.body.classList.add('player-open');
    const [p, s, h] = await Promise.allSettled([api.getProfile(user), botApi.stats(user), botApi.history(user)]);
    if (shown !== user) return; // another profile was opened meanwhile
    if (p.status === 'rejected') {
      $('#pp-stats').html('');
      return msg(p.reason.status === 404 ? `There is no player called “${user}”.` : `Could not load the profile: ${p.reason.message}`);
    }
    shown = p.value.username;
    noteAvatar(shown, p.value.avatar);
    history.replaceState(null, '', profileLink(shown, true));
    renderHead(p.value);
    renderStats(s.status === 'fulfilled' ? s.value : null);
    renderGames(h.status === 'fulfilled' ? h.value : null);
  }

  function close() {
    if (!isOpen()) return;
    shown = null;
    $page.prop('hidden', true);
    document.body.classList.remove('player-open');
    // Back to where the page was opened from, without the profile link.
    const back = new URL(returnUrl || location.pathname, location.href);
    back.searchParams.delete('player');
    back.searchParams.delete('full');
    history.replaceState(null, '', back.pathname + back.search + back.hash);
    returnUrl = null;
  }

  $('#pp-close').on('click', close);
  $(document).on('keydown', (e) => {
    if (!isOpen() || e.key !== 'Escape' || $('dialog[open]').length || e.target.closest?.('input, textarea, select')) return;
    e.preventDefault();
    e.stopImmediatePropagation(); // the main menu under it stays open
    close();
  });

  return { open, close, isOpen };
}
