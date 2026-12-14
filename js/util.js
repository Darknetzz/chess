// Small shared helpers.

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

/** CS2-style rating brackets: [lowest rating, label]. Index = bracket class rb-N. */
const RATING_BRACKETS = [0, 1000, 1200, 1400, 1600, 1800, 2000];

/** A rating as a slanted badge coloured by its bracket. */
export function ratingHtml(r) {
  const n = Number(r);
  let i = 0;
  while (i + 1 < RATING_BRACKETS.length && n >= RATING_BRACKETS[i + 1]) i++;
  const hi = RATING_BRACKETS[i + 1];
  const range = hi === undefined ? `${RATING_BRACKETS[i]}+` : i === 0 ? `Under ${hi}` : `${RATING_BRACKETS[i]}–${hi - 1}`;
  return `<span class="rating-badge rb-${i}" title="${range}">${esc(r)}</span>`;
}

/** A leaderboard position; 1–3 get gold, silver and bronze. */
export const rankHtml = (n) => `<span class="rank${n >= 1 && n <= 3 ? ` rank-${n}` : ''}">${esc(n)}</span>`;
