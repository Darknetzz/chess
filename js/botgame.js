// Client for the bot API (/api/games). The board uses it for every live game: it plays, spectates
// and drives the in-browser Stockfish through exactly the same endpoints a bot would.
// URL: ?game=<id> to watch or resume, ?game=<id>#token=<token> (or &token=) to join as that side.
// Tokens are moved out of the URL into localStorage right away, so reloads resume the game.

const BASE = new URL('../api/games/', import.meta.url);
const ID_RE = /^[A-Za-z0-9]{10}$/;
const KEY = (id) => `chess.net.${id}`;

export class BotApiError extends Error {
  constructor(message, status, code) {
    super(message);
    Object.assign(this, { status, code });
  }
}

async function req(path, { method = 'GET', body, token, signal, headers = {} } = {}) {
  if (body) headers['Content-Type'] = 'application/json';
  if (token && method === 'GET') headers.Authorization = `Bearer ${token}`;
  let res;
  try {
    res = await fetch(new URL(path, BASE), { method, signal, cache: 'no-store', headers, body: body ? JSON.stringify(body) : undefined });
  } catch (err) {
    throw new BotApiError(err.name === 'AbortError' ? 'Aborted' : 'Network error', 0, 'network');
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) throw new BotApiError(data?.message || `Request failed (${res.status})`, res.status, data?.error);
  return data;
}

/** Per-game local data: { token, engineToken, engineLevel, analysis, invite, botToken, saved }. */
export const netStore = {
  get(id) {
    try {
      return JSON.parse(localStorage.getItem(KEY(id)) || 'null') || {};
    } catch {
      return {};
    }
  },
  set(id, patch) {
    try {
      localStorage.setItem(KEY(id), JSON.stringify({ ...this.get(id), ...patch }));
    } catch {
      /* storage unavailable: the game still works until reload */
    }
  },
  /** Player tokens of every game this browser has joined. */
  tokens() {
    const out = [];
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (!k?.startsWith('chess.net.')) continue;
        const t = this.get(k.slice('chess.net.'.length)).token;
        if (t) out.push(t);
      }
    } catch {
      /* storage unavailable */
    }
    return out;
  },
  drop(id) {
    try {
      localStorage.removeItem(KEY(id));
    } catch {
      /* ignore */
    }
  },
};

/** { id, token, ...stored } from the page URL, or null when no game is requested. */
export function remoteFromUrl(loc = location) {
  const params = new URLSearchParams(loc.search);
  const id = params.get('game');
  if (!id || !ID_RE.test(id)) return null;
  const urlToken = new URLSearchParams(loc.hash.slice(1)).get('token') || params.get('token');
  if (urlToken) {
    // A token in the link replaces whatever this browser had for the game (e.g. joining from an invite).
    const prev = netStore.get(id);
    netStore.set(id, prev.token === urlToken ? {} : { token: urlToken, engineToken: null, analysis: null, invite: null, botToken: null });
    history.replaceState(null, '', `${loc.pathname}?game=${id}`);
  }
  const stored = netStore.get(id);
  return { ...stored, id, token: stored.token || null };
}

/** Shareable link for a game; with a token it joins as that side. */
export const gameLink = (id, token) => {
  const u = new URL(location.pathname, location.origin);
  u.search = `?game=${id}`;
  if (token) u.hash = `token=${token}`;
  return u.href;
};

export const botApi = {
  create: (opts) => req('', { method: 'POST', body: opts }),
  get: (id, token) => req(id, { token }),
  byToken: (token) => req('by-token', { token }),
  wait: (id, since, token, signal) => req(`${id}/wait?since=${since}`, { token, signal }),
  move: (id, token, move) => req(`${id}/move`, { method: 'POST', body: { token, move } }),
  resign: (id, token) => req(`${id}/resign`, { method: 'POST', body: { token } }),
  abort: (id, token) => req(`${id}/abort`, { method: 'POST', body: { token } }),
  draw: (id, token, action) => req(`${id}/draw`, { method: 'POST', body: { token, action } }),
  /** Make a ranked game casual before the first move: request, accept, decline, switch (host only). */
  casual: (id, token, action) => req(`${id}/casual`, { method: 'POST', body: { token, action } }),
  takeback: (id, token, action, opponentToken) => req(`${id}/takeback`, { method: 'POST', body: { token, action, opponent_token: opponentToken } }),
  setName: (id, token, name) => req(`${id}/name`, { method: 'POST', body: { token, name } }),
  /** Tie the token's side to the logged-in account (the server reads the session cookie); no-op for guests. */
  claim: (id, token) => req(`${id}/claim`, { method: 'POST', body: { token } }),
  /** Sides the logged-in account (session cookie) may get a new token for: it created the game, or is an admin. */
  recoverable: (id) => req(`${id}/recover`),
  /** New token for that side ({ ...state, you, token }); the old one stops working. */
  recover: (id, side) => req(`${id}/recover`, { method: 'POST', body: { side }, headers: { 'X-Requested-With': 'chess' } }),
  stats: (user) => req(`stats?user=${encodeURIComponent(user)}`),
  /** Every finished game of an account, newest first: { total, games }. */
  history: (user) => req(`history?user=${encodeURIComponent(user)}`),
  leaderboard: (kind, limit = 50) => req(`leaderboard?kind=${encodeURIComponent(kind)}&limit=${limit}`),
  live: (limit = 20) => req(`live?limit=${limit}`),
  recent: (limit = 20) => req(`recent?limit=${limit}`),
  /** Does the signed-in account keep its games out of the live / recent feeds? POST with hidden to change it. */
  feedHidden: (hidden) => req('privacy', hidden === undefined ? {} : { method: 'POST', body: { hidden }, headers: { 'X-Requested-With': 'chess' } }),
  /** Server defaults for new games: { fair_view }. */
  defaults: () => req('defaults'),
  /** Ongoing games of these player tokens, each with the side it plays ("you"). */
  mine: async (tokens) => {
    // The server takes up to 100 tokens a call: a browser that has joined more games asks in batches.
    const valid = [...new Set(tokens)].filter((t) => typeof t === 'string' && t.length <= 200);
    const batches = [];
    for (let i = 0; i < valid.length; i += 100) batches.push(valid.slice(i, i + 100));
    const parts = await Promise.all(batches.map((b) => req('mine', { method: 'POST', body: { tokens: b } })));
    const games = parts.flatMap((p) => p.games || []);
    games.sort((a, b) => (b.last_move_at || b.created_at) - (a.last_move_at || a.created_at));
    return { games };
  },
};
