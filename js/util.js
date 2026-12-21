// Small shared helpers.
import { icon } from './icons.js';

/** Escape text for use in HTML (element content and quoted attributes). */
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export const USERNAME_RE = /^[A-Za-z0-9_-]{3,24}$/;

const DRAW_TEXT = { threefold: 'threefold repetition', fifty_move: '50-move rule', insufficient_material: 'insufficient material', agreement: 'agreement' };

const UNRATED = {
  guest: 'Unrated (guest)',
  self: 'Unrated (vs yourself)',
  assisted: 'Casual (Stockfish help)',
  custom: 'Casual (custom start)',
  casual: 'Casual',
  voided: 'Voided',
};

/**
 * Whether an online game counts toward a rating, from the server's "unrated" reason (null = it does): "Ranked",
 * "Casual", "Unrated (guest)" (ranked, but a side was not logged in)… Older servers only send "rated".
 */
export function ratedText(g) {
  if (g.unrated === undefined) return g.rated === false ? 'Casual' : 'Ranked';
  // While on, a side may still log in (and be bound to its account).
  if (g.unrated === 'guest' && g.status === 'ongoing') return 'Ranked (counts once both players are logged in)';
  return g.unrated ? UNRATED[g.unrated] || 'Unrated' : 'Ranked';
}

/** How an online game ended, from the server's status + reason: "Checkmate", "Black resigned", "White ran out of time", "Draw by agreement"… */
export function endText(status, reason) {
  const who = reason?.startsWith('black') ? 'Black' : 'White';
  switch (status) {
    case 'checkmate': return 'Checkmate';
    case 'stalemate': return 'Stalemate';
    case 'resigned': return `${who} resigned`;
    case 'timeout': return `${who} ran out of time`;
    case 'draw': return DRAW_TEXT[reason] ? `Draw by ${DRAW_TEXT[reason]}` : 'Draw';
    case 'aborted':
      if (reason === 'not_joined') return 'Aborted, the opponent never joined';
      if (reason === 'admin') return 'Aborted by an admin';
      return reason?.endsWith('_aborted') ? `Aborted by ${who}` : `Aborted, ${who} made no first move`;
    default: return String(status ?? '').replace(/_/g, ' ');
  }
}

/** CS2-style rating brackets: the lowest rating of each. Index = bracket class rb-N. */
const RATING_BRACKETS = [0, 1000, 1200, 1400, 1600, 1800, 2000];

/** The ratings bracket i covers: "Under 1000", "1000–1199", "2000+". */
function bracketRange(i) {
  const lo = RATING_BRACKETS[i];
  const hi = RATING_BRACKETS[i + 1];
  return hi === undefined ? `${lo}+` : i === 0 ? `Under ${hi}` : `${lo}–${hi - 1}`;
}

/** All rating brackets as badges in their colours, lowest first. */
export const bracketsHtml = () => RATING_BRACKETS.map((_, i) => `<span class="rating-badge rb-${i} rb-sm">${bracketRange(i)}</span>`).join('');

/** A rating as a slanted badge coloured by its bracket. size: '' | 'sm' | 'lg'. */
export function ratingHtml(r, size = '') {
  const n = Number(r);
  let i = 0;
  while (i + 1 < RATING_BRACKETS.length && n >= RATING_BRACKETS[i + 1]) i++;
  return `<span class="rating-badge rb-${i}${size ? ` rb-${size}` : ''}" title="${bracketRange(i)}">${esc(r)}</span>`;
}

const PLACES = ['1st', '2nd', '3rd'];

/** A leaderboard position; 1–3 get a gold, silver or bronze cup. prefix: e.g. '#'. */
export function rankHtml(n, prefix = '') {
  const top = n >= 1 && n <= 3;
  return top
    ? `<span class="rank rank-${n}" title="${PLACES[n - 1]} place">${icon('trophy')}${esc(prefix)}${esc(n)}</span>`
    : `<span class="rank">${esc(prefix)}${esc(n)}</span>`;
}

/** The rating ladders, in display order. */
export const LADDERS = [['overall', 'Overall'], ['players', 'vs players'], ['stockfish', 'vs Stockfish'], ['bots', 'Bots']];

/** One card per ladder (Bots only once rated there) from a stats().ratings object. peak: add the peak rating. */
export function ratingCardsHtml(ratings, { peak = false } = {}) {
  return LADDERS.filter(([k]) => k !== 'bots' || ratings?.bots).map(([k, label]) => {
    const r = ratings?.[k];
    const sub = r ? `${rankHtml(r.rank, '#')} of ${r.of}${peak ? ` · peak ${ratingHtml(r.peak, 'sm')}` : ''}` : 'unrated';
    return `<div class="me-rating"><span class="muted">${label}</span>${r ? ratingHtml(r.rating, 'lg') : '<b>–</b>'}<span class="muted">${sub}</span></div>`;
  }).join('');
}
