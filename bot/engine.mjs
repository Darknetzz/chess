// Server-side Stockfish for headless games: the vendored single-threaded WASM build run under Node,
// one child process per engine, spoken to over UCI on stdio. Capped in processes, depth and time.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const SF = fileURLToPath(new URL('../vendor/stockfish/stockfish-19-lite-single.js', import.meta.url));

class Proc {
  constructor() {
    this.child = spawn(process.execPath, [SF], { stdio: ['pipe', 'pipe', 'ignore'] });
    this.listener = null;
    this.dead = false;
    createInterface({ input: this.child.stdout }).on('line', (l) => this.listener?.(l.trim()));
    this.child.on('exit', () => {
      this.dead = true;
      this.listener?.('__exit__');
    });
    this.child.stdin.on('error', () => {}); // EPIPE after a crash surfaces through 'exit'
  }

  send(...lines) {
    if (!this.dead) this.child.stdin.write(lines.join('\n') + '\n');
  }

  /** Resolve with the first line matching `want` within `ms`, else reject. */
  until(want, ms) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => done(new Error('engine timeout')), ms);
      const done = (e, v) => {
        clearTimeout(t);
        this.listener = null;
        e ? reject(e) : resolve(v);
      };
      this.listener = (l) => {
        if (l === '__exit__') done(new Error('engine exited'));
        else if (want(l)) done(null, l);
      };
    });
  }

  kill() {
    this.dead = true;
    this.child.kill();
  }
}

/**
 * Pool of at most `maxProcs` engines with a FIFO queue.
 * bestMove(fen, level, capMs?) resolves with a UCI move or null (no legal move); capMs caps the search time.
 * evaluate(fen) resolves with { cp, mate } for the side to move.
 * analyse(fen, { lines, depth, ms }) resolves with { depth, lines: [{ cp, mate, depth, pv }] }, best line first.
 * hash: MB of hash per engine. maxProcs 0 holds every job in the queue (see configure).
 */
export function enginePool({ maxProcs = 2, maxDepth = 30, maxMs = 2000, hash = 16 } = {}) {
  const idle = [];
  const queue = [];
  let running = 0;

  async function fresh() {
    const p = new Proc();
    p.send('uci');
    await p.until((l) => l === 'uciok', 15_000);
    p.send('setoption name Threads value 1', `setoption name Hash value ${hash}`, 'isready');
    await p.until((l) => l === 'readyok', 15_000);
    return p;
  }

  async function search(fen, level, capMs) {
    const lvl = Math.max(0, Math.min(20, level | 0));
    // Same strength curve as the browser bot (botSearch in js/engine.js), clamped by the server caps.
    const s = lvl <= 15 ? { depth: lvl + 1, ms: 50 + lvl * 50 } : { depth: 16 + (lvl - 15) * 3, ms: 800 + (lvl - 15) * 340 };
    const depth = Math.min(s.depth, maxDepth);
    const ms = Math.max(20, Math.min(s.ms, maxMs, capMs ?? Infinity));
    let p = idle.pop();
    if (!p || p.dead) p = await fresh();
    try {
      p.send(`setoption name Skill Level value ${lvl}`, 'ucinewgame', `position fen ${fen}`, `go depth ${depth} movetime ${ms}`);
      const line = await p.until((l) => l.startsWith('bestmove'), ms + 10_000);
      idle.push(p);
      const mv = line.split(/\s+/)[1];
      return mv && mv !== '(none)' ? mv : null;
    } catch (e) {
      p.kill();
      throw e;
    }
  }

  /** Full-strength eval of fen: { cp, mate } from the side to move's point of view (one of them null). */
  async function evaluate(fen) {
    const depth = Math.min(12, maxDepth);
    const ms = Math.max(200, maxMs);
    let p = idle.pop();
    if (!p || p.dead) p = await fresh();
    try {
      let score = { cp: 0, mate: null };
      p.send('setoption name Skill Level value 20', 'ucinewgame', `position fen ${fen}`, `go depth ${depth} movetime ${ms}`);
      await p.until((l) => {
        const m = /\bscore (cp|mate) (-?\d+)/.exec(l);
        if (m && !/\b(lowerbound|upperbound)\b/.test(l)) score = m[1] === 'cp' ? { cp: +m[2], mate: null } : { cp: null, mate: +m[2] };
        return l.startsWith('bestmove');
      }, ms + 10_000);
      idle.push(p);
      return score;
    } catch (e) {
      p.kill();
      throw e;
    }
  }

  /**
   * Full-strength analysis of fen with up to 3 lines (MultiPV), within the pool's depth and time caps.
   * Scores are from the side to move's point of view; pv is a list of UCI moves. No legal move: no lines.
   */
  async function analyse(fen, { lines = 1, depth, ms } = {}) {
    const n = Math.max(1, Math.min(3, lines | 0));
    const d = Math.max(1, Math.min(depth | 0 || maxDepth, maxDepth));
    const t = Math.max(100, Math.min(ms | 0 || maxMs, maxMs));
    let p = idle.pop();
    if (!p || p.dead) p = await fresh();
    try {
      const byDepth = new Map(); // depth -> (multipv rank -> exact line)
      p.send('setoption name Skill Level value 20', `setoption name MultiPV value ${n}`, 'ucinewgame', `position fen ${fen}`, `go depth ${d} movetime ${t}`);
      await p.until((l) => {
        const at = l.indexOf(' pv ');
        const m = /\bscore (cp|mate) (-?\d+)/.exec(l);
        if (l.startsWith('info ') && at > 0 && m && !/\b(lowerbound|upperbound)\b/.test(l)) {
          const dep = +(/\bdepth (\d+)/.exec(l)?.[1] ?? 0);
          if (!byDepth.has(dep)) byDepth.set(dep, new Map());
          byDepth.get(dep).set(+(/\bmultipv (\d+)/.exec(l)?.[1] ?? 1), {
            cp: m[1] === 'cp' ? +m[2] : null,
            mate: m[1] === 'mate' ? +m[2] : null,
            depth: dep,
            pv: l.slice(at + 4).trim().split(/\s+/),
          });
        }
        return l.startsWith('bestmove');
      }, t + 10_000);
      p.send('setoption name MultiPV value 1'); // the process goes back to the pool for other searches
      idle.push(p);
      // The deepest iteration that reported every line: one cut short by the time limit would mix depths.
      const full = Math.max(0, ...[...byDepth.values()].map((v) => v.size));
      const best = Math.max(0, ...[...byDepth].filter(([, v]) => v.size === full).map(([k]) => k));
      const found = byDepth.get(best) ?? new Map();
      const out = [...found.keys()].sort((a, b) => a - b).slice(0, n).map((k) => found.get(k));
      return { depth: out[0]?.depth ?? 0, lines: out };
    } catch (e) {
      p.kill();
      throw e;
    }
  }

  function pump() {
    while (idle.length > maxProcs) idle.pop().kill(); // after configure() lowered the cap
    while (running < maxProcs && queue.length) {
      const job = queue.shift();
      running++;
      job
        .run()
        .then(job.resolve, job.reject)
        .finally(() => {
          running--;
          pump();
        });
    }
  }

  const enqueue = (run) =>
    new Promise((resolve, reject) => {
      queue.push({ run, resolve, reject });
      pump();
    });

  return {
    bestMove: (fen, level, capMs) => enqueue(() => search(fen, level, capMs)),
    evaluate: (fen) => enqueue(() => evaluate(fen)),
    analyse: (fen, opts) => enqueue(() => analyse(fen, opts)),
    stats: () => ({ running, queued: queue.length, max_procs: maxProcs, max_depth: maxDepth, max_ms: maxMs }),
    /** Change the caps at runtime (admin page). Searches already running finish; spare idle engines are stopped. */
    configure(opts) {
      ({ maxProcs = maxProcs, maxDepth = maxDepth, maxMs = maxMs } = opts);
      while (idle.length > maxProcs) idle.pop().kill();
      pump();
    },
    close: () => idle.splice(0).forEach((p) => p.kill()),
  };
}
