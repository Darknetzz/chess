// Fair play: after a game, compare each human side's moves with Stockfish and look at how long they took and how often
// the player left the tab while on move. The result is a 0-100 suspicion score for an admin to review, never proof.
import { Chess } from '../vendor/chess.js/chess.js';

const CAP = 1000; // centipawns: losses and mate scores are capped here
const DECIDED = 500; // positions already this lopsided say little about engine help: not scored
const fromUci = (u) => ({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
const cp = (l) => (l.mate != null ? Math.sign(l.mate) * CAP : Math.max(-CAP, Math.min(CAP, l.cp ?? 0)));
const clamp01 = (x) => Math.max(0, Math.min(1, x));

/**
 * Engine comparison of one side's moves. pool: enginePool (analyse/evaluate). Returns
 * { scored, top1, top3, acpl, detail: [[ply, rank (1-3, 0 = not in the top 3), loss cp]] }.
 * startFen: position "moves" start from; side: 'w' | 'b'; from: first ply that counts (custom start history and the opening are skipped).
 */
export async function scanMoves(pool, { startFen, moves, side, from = 0, depth, ms = 1000 }) {
  const chess = new Chess(startFen);
  const detail = [];
  let top1 = 0;
  let top3 = 0;
  let loss = 0;
  for (let i = 0; i < moves.length; i++) {
    const uci = moves[i];
    if (i >= from && chess.turn() === side && chess.moves().length > 1) {
      const fen = chess.fen();
      const a = await pool.analyse(fen, { lines: 3, depth, ms });
      const best = a.lines[0];
      if (best && Math.abs(cp(best)) <= DECIDED) {
        const rank = a.lines.findIndex((l) => l.pv[0] === uci) + 1;
        let played;
        if (rank) played = cp(a.lines[rank - 1]);
        else {
          const c = new Chess(fen);
          c.move(fromUci(uci));
          if (c.isCheckmate()) played = CAP;
          else if (c.isGameOver()) played = 0;
          else played = -cp(await pool.evaluate(c.fen())); // the opponent's view, flipped
        }
        const l = Math.max(0, Math.min(CAP, cp(best) - played));
        detail.push([i + 1, rank, Math.round(l)]);
        if (rank === 1) top1++;
        if (rank) top3++;
        loss += l;
      }
    }
    chess.move(fromUci(uci));
  }
  const n = detail.length;
  return { scored: n, top1: n ? top1 / n : null, top3: n ? top3 / n : null, acpl: n ? loss / n : null, detail };
}

/** Think times of one side (ms per own move from ply `from` on): mean and coefficient of variation (spread / mean). */
export function timeStats(times) {
  if (!times.length) return { n: 0, mean: null, cv: null };
  const mean = times.reduce((a, b) => a + b, 0) / times.length;
  const sd = Math.sqrt(times.reduce((a, b) => a + (b - mean) ** 2, 0) / times.length);
  return { n: times.length, mean, cv: mean > 0 ? sd / mean : null };
}

/**
 * Suspicion score 0-100 from what was measured (missing parts add nothing):
 *   up to 50 for engine first-choice matches above 50% (full at 90%),
 *   up to 30 for an average centipawn loss below 40 (full at 10),
 *   up to 10 for very even think times (time spread / mean below 0.5, full at 0.15),
 *   up to 10 for time away from the tab while on move (full at half of the think time).
 * Rough on purpose: a strong honest player can score high in a short or one-sided game. For review only.
 */
export function scoreSide({ top1 = null, acpl = null, cv = null, awayShare = null }) {
  let s = 0;
  if (top1 != null) s += 50 * clamp01((top1 - 0.5) / 0.4);
  if (acpl != null) s += 30 * clamp01((40 - acpl) / 30);
  if (cv != null) s += 10 * clamp01((0.5 - cv) / 0.35);
  if (awayShare != null) s += 10 * clamp01(awayShare / 0.5);
  return Math.round(s);
}
