// Small shared helpers.

/** Escape text for use in HTML (element content and quoted attributes). */
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export const USERNAME_RE = /^[A-Za-z0-9_-]{3,24}$/;

const DRAW_TEXT = { threefold: 'threefold repetition', fifty_move: '50-move rule', insufficient_material: 'insufficient material', agreement: 'agreement' };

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
